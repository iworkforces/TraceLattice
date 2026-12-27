# TraceLattice

[![npm version](https://img.shields.io/npm/v/%40iworkforces%2Ftracelattice?color=blue&label=npm)](https://www.npmjs.com/package/@iworkforces/tracelattice)

An MCP server that gives AI agents structured sequential thinking with tool and skill recommendations. Thoughts live in a DAG, reasoning strategies are pluggable, and confidence scores can be calibrated against recorded outcomes.

## Features

- 11 thought types: regular, hypothesis, verification, critique, synthesis, meta, tool_call, tool_observation, assumption, decomposition, backtrack
- DAG-based thought graph with 8 edge kinds (sequence, branch, merge, verifies, critiques, derives_from, tool_invocation, revises), topological traversal, and graph analytics (`graph_signals`, per-thought `graph_context`, graph-aware warnings)
- Pluggable reasoning strategies. Sequential by default, or Tree-of-Thought with BFS/beam search and plateau detection
- Tool interleave: suspend a thinking chain, run a tool call, then resume where you left off
- Confidence calibration with raw-prior shrinkage, plus Brier score and Expected Calibration Error (ECE) for recorded raw predictions
- Branch compression: cold branches get rolled into summaries automatically, with a sliding-window dehydration policy
- Outcome recording for tool_call/tool_observation results with metadata
- Tool and skill recommendations with confidence scores, rationales, and automatic discovery
- Per-session isolation with TTL eviction and LRU caching
- CLI transports: stdio (default) and Streamable HTTP (production). A stateless HTTP JSON-RPC transport is also available as a library transport
- Strict TypeScript, Valibot validation, and a 20-service DI container

## Install

Requires [Node.js](https://nodejs.org/) v22+ for development and build tooling. The packaged CLI is built with a Bun shebang, so install [Bun](https://bun.sh/) when running the `tracelattice` binary directly.

```bash
npm install -g @iworkforces/tracelattice
```

## Configure your MCP client

The default transport is stdio. Add the server to your client:

### Claude Code

User-scoped (`~/.claude.json`) or project-scoped (`.mcp.json` in project root):

```json
{
	"mcpServers": {
		"tracelattice": {
			"command": "tracelattice"
		}
	}
}
```

Or via CLI:

```bash
claude mcp add tracelattice -- tracelattice
```

### Codex CLI

User-scoped (`~/.codex/config.toml`) or project-scoped (`.codex/config.toml`):

```toml
[mcp_servers.tracelattice]
command = "tracelattice"
```

Or via CLI:

```bash
codex mcp add tracelattice -- tracelattice
```

### Grok Build

Add TraceLattice as a local MCP server:

```bash
grok mcp add tracelattice -- tracelattice
```

For a project-scoped MCP configuration, add `--scope project`:

```bash
grok mcp add --scope project tracelattice -- tracelattice
```

### OpenCode

Global (`~/.config/opencode/opencode.json`) or project-scoped (`.opencode.json`):

```json
{
	"mcpServers": {
		"tracelattice": {
			"type": "local",
			"command": ["npx", "-y", "@iworkforces/tracelattice"],
			"enabled": true,
			"environment": {
				"TRACELATTICE_TRANSPORT_TYPE": "stdio",
				"TRACELATTICE_MAX_HISTORY_SIZE": "10000",
				"TRACELATTICE_LOG_LEVEL": "debug"
			}
		}
	}
}
```

## Configuration

### Server

Set `TRACELATTICE_LOG_LEVEL` in the process environment to `debug`, `info`, `warn`, or `error`:

```bash
TRACELATTICE_LOG_LEVEL=debug tracelattice
```

At `info`, an accepted thought writes at most one line, with its session id, thought number and thought
type; a suspended `tool_call` writes none. The text of thoughts, observations and recommendations is
never written at `info`. At `debug`, the log adds the full formatted text of each of those thoughts and
the messages for branch registration, session reset, and history and branch trimming, so treat a debug
log as sensitive.

Log lines go to stderr, and the server never waits for a reader of it. While stderr is not read, the
process keeps up to 1 MiB of lines and drops later ones, so lines can be missing; once stderr is read
again, one line reports how many were dropped. A single line above 1 MiB is always dropped and counted.
Before it exits, the CLI gives a reader up to two seconds to take the lines that are left. If it has a
failure to report, it waits as long again for that report. Both waits end with the shutdown deadline.

Supported environment variables override values from configuration files. The defaults below describe
`ServerConfig` when no file or environment override is present; `.example.env` contains explicit example
overrides, not another set of defaults.

| Variable                                | Default      | Description                                                                                   |
| --------------------------------------- | ------------ | --------------------------------------------------------------------------------------------- |
| `TRACELATTICE_CONFIG`                   | search paths | Explicit YAML or JSON configuration file                                                      |
| `TRACELATTICE_MAX_HISTORY_SIZE`         | `10000`      | Maximum thoughts to keep in history                                                           |
| `TRACELATTICE_MAX_BRANCHES`             | `50`         | Maximum number of branches                                                                    |
| `TRACELATTICE_MAX_BRANCH_SIZE`          | `100`        | Maximum size of each branch                                                                   |
| `TRACELATTICE_LOG_LEVEL`                | `info`       | Log level: `debug`, `info`, `warn`, `error`                                                   |
| `TRACELATTICE_PRETTY_LOG`               | `true`       | Only the literal `false` disables pretty logging; other values do not override a file setting |
| `TRACELATTICE_SESSION_MAX_PER_OWNER`    | `50`         | Maximum isolated sessions per owner                                                           |
| `TRACELATTICE_TOOL_INTERLEAVE_TTL_MS`   | `60000`      | Suspended tool-call token TTL in ms                                                           |
| `TRACELATTICE_TOOL_INTERLEAVE_SWEEP_MS` | `60000`      | Expired suspension cleanup interval in ms, at most 2147483647                                 |

A session holds at most 64 suspended tool calls at a time, a fixed limit. A call is pending until its `tool_observation` arrives or its token expires after `TRACELATTICE_TOOL_INTERLEAVE_TTL_MS`. At the limit a further `tool_call` is refused with `SUSPENSION_LIMIT_REACHED` and records nothing; earlier tokens stay valid.

A `tool_result` may nest objects and arrays at most 256 levels deep, also a fixed limit. A deeper one is refused with a validation error that names `tool_result`, records nothing and leaves the token usable. Its size is not limited.

### Config files

Configuration files are loaded from the first valid path in this order: an explicit `ConfigLoader` path or `TRACELATTICE_CONFIG` replaces the search list; otherwise `.claude/config.json`, `.claude/config.yaml`, `.claude/config.yml`, then the same filenames under `~/.claude/`. An invalid file is logged and the next candidate is tried. A file named explicitly that does not exist is logged as an error on stderr too, while missing default files are skipped silently. With no valid file, the loader applies environment overrides to an empty object; `ServerConfig` supplies defaults. Only supported environment variables override file values. Logging (`logLevel` and `prettyLog`) is read from the loaded file/environment configuration separately from `ServerConfig`.

`persistence.enabled`, `persistence.options.persistBranches`, `persistence.options.enableWAL` and the boolean feature flags accept only `true` and `false`, without quotes. Any other value, such as `"false"` or `0`, stops startup with an error that names the setting, before any storage is opened.

```yaml
maxHistorySize: 10000
maxBranches: 50
maxBranchSize: 100
skillDirs:
  - .claude/skills
  - ~/.claude/skills
  - .agents/skills
  - ~/.agents/skills
discoveryCache:
  ttl: 42000 # example override in milliseconds; default 300000, env TTL is seconds
  maxSize: 100
persistence:
  enabled: false
  backend: memory # memory, file, or sqlite
  options:
    dataDir: ./.tracelattice
    dbPath: ./.tracelattice/history.db
persistenceBufferSize: 7 # example file-only override; default 100
persistenceFlushInterval: 750 # milliseconds, file-only; default 1000
persistenceMaxRetries: 2 # example file-only override; default 3
persistenceMaxPendingThoughtsPerSession: 500 # example file-only override; default and maximum 10000
persistenceWriteTimeout: 5000 # milliseconds, file-only; default 5000, maximum 2147483647
features:
  dagEdges: true
  reasoningStrategy: sequential # sequential or tot
  calibration: true
  compression: true
  toolInterleave: true
  newThoughtTypes: true
  outcomeRecording: true
toolInterleaveTtlMs: 45000 # example override in milliseconds; default 60000
toolInterleaveSweepMs: 55000 # example override in milliseconds; default 60000, maximum 2147483647
maxSessionsPerOwner: 50
```

### Feature flags

All feature flags default to enabled in `ServerConfig`. Set a boolean flag to `false` or `0` to opt out, or to `true` or `1` to opt back in.

| Variable                                   | Description                                                              |
| ------------------------------------------ | ------------------------------------------------------------------------ |
| `TRACELATTICE_FEATURES_DAG_EDGES`          | Enable DAG edges for thought relationships                               |
| `TRACELATTICE_FEATURES_CALIBRATION`        | Enable raw-prior confidence calibration                                  |
| `TRACELATTICE_FEATURES_COMPRESSION`        | Enable branch compression for cold branches                              |
| `TRACELATTICE_FEATURES_TOOL_INTERLEAVE`    | Enable suspend/resume for tool calls                                     |
| `TRACELATTICE_FEATURES_NEW_THOUGHT_TYPES`  | Enable tool_call, tool_observation, assumption, decomposition, backtrack |
| `TRACELATTICE_FEATURES_OUTCOME_RECORDING`  | Enable outcome recording for tool results                                |
| `TRACELATTICE_FEATURES_REASONING_STRATEGY` | Strategy: `sequential` (default) or `tot`                                |

### Transport

| Variable                                                 | Default                 | Description                                                 |
| -------------------------------------------------------- | ----------------------- | ----------------------------------------------------------- |
| `TRACELATTICE_TRANSPORT_TYPE`                            | `stdio`                 | Transport: `stdio` or `streamable-http`                     |
| `TRACELATTICE_STREAMABLE_HTTP_PORT`                      | `9007`                  | Port for Streamable HTTP server                             |
| `TRACELATTICE_STREAMABLE_HTTP_HOST`                      | `localhost`             | Host for Streamable HTTP server                             |
| `TRACELATTICE_STREAMABLE_HTTP_STATEFUL`                  | `true`                  | Enable stateful session tracking                            |
| `TRACELATTICE_STREAMABLE_HTTP_MAX_SESSIONS`              | unset                   | Maximum retained transport sessions                         |
| `TRACELATTICE_STREAMABLE_HTTP_SESSION_IDLE_TIMEOUT_MS`   | unset                   | Transport-session idle timeout in milliseconds              |
| `TRACELATTICE_STREAMABLE_HTTP_SESSION_SWEEP_INTERVAL_MS` | unset                   | Idle-session sweep interval in milliseconds                 |
| `TRACELATTICE_CORS_ORIGIN`                               | `*`                     | CORS origin                                                 |
| `TRACELATTICE_ENABLE_CORS`                               | `true`                  | Enable CORS preflight                                       |
| `TRACELATTICE_ALLOWED_HOSTS`                             | derived from bound host | Comma-separated allowed `Host` header values                |
| `TRACELATTICE_TRUST_PROXY_HOPS`                          | `0`                     | Proxies in front that append to `X-Forwarded-For`           |
| `TRACELATTICE_SHUTDOWN_DEADLINE_MS`                      | `30000`                 | Total CLI shutdown budget in ms (stdio and Streamable HTTP) |

### Skill discovery

| Variable                                | Default                                                                     | Description                                             |
| --------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------- |
| `TRACELATTICE_SKILL_DIRS`               | `.claude/skills:<home>/.claude/skills:.agents/skills:<home>/.agents/skills` | Colon-separated skill directories                       |
| `TRACELATTICE_TOOL_DIRS`                | `.claude/tools:<home>/.claude/tools`                                        | Colon-separated tool directories                        |
| `TRACELATTICE_DISCOVERY_CACHE_TTL`      | `300`                                                                       | Discovery cache TTL in seconds; stored internally as ms |
| `TRACELATTICE_DISCOVERY_CACHE_MAX_SIZE` | `100`                                                                       | Discovery cache max entries                             |
| `TRACELATTICE_WATCHER_VERBOSE`          | unset                                                                       | Log skill watcher events when set to `true`             |

The default skill paths include project-local `.claude/skills` and `.agents/skills` plus both paths
under the user's home directory. The default tool paths include only `.claude/tools` and its home
directory counterpart. Setting either root variable replaces its entire default list; `~` in an
environment value is not expanded by `ConfigLoader`. Empty entries, as in `/a::/b`, are ignored in
these variables and in the `skillDirs` and `toolDirs` lists of a configuration file. A variable that is
set but empty means no directories. Discovery reads and watches only the files directly in each
directory: subdirectories are not watched. `TRACELATTICE_DISCOVERY_CACHE_TTL=300` means
300 seconds and becomes `discoveryCache.ttl: 300000` milliseconds. The interleave environment
variables ending in `_MS` and the corresponding YAML fields use milliseconds.

`persistenceBufferSize` (default 100 thoughts), `persistenceFlushInterval` (default 1000 ms),
`persistenceMaxRetries` (default 3), `persistenceMaxPendingThoughtsPerSession` (default 10000,
allowed 1 to 10000), and `persistenceWriteTimeout` (default 5000 ms, above 0 and at most 2147483647)
are YAML/JSON settings, not environment variables. There are no
`TRACELATTICE_PERSISTENCE_BUFFER_SIZE`, `TRACELATTICE_PERSISTENCE_FLUSH_INTERVAL`,
`TRACELATTICE_PERSISTENCE_MAX_RETRIES`, `TRACELATTICE_PERSISTENCE_MAX_PENDING_THOUGHTS_PER_SESSION`,
or `TRACELATTICE_PERSISTENCE_WRITE_TIMEOUT` overrides.

`persistenceWriteTimeout` is the deadline for each persistence backend write, for the `clearSession` or
`clearAll` call of a session or global reset, and, during `stop()`, for the `close()` of a server-owned
backend. A write still pending at the deadline fails with `PERSISTENCE_WRITE_TIMEOUT` and is reported
once through `persistenceError`; it is kept as a failed write unless a newer snapshot of the same
branch, edges or summaries first replaced it during that call, and the drain that sent it rejects
either way. A timer
retry of that failed write that times out again is logged but not reported again. A reset whose clear
misses the deadline fails with `PERSISTENCE_WRITE_TIMEOUT` through the failed-reset path and leaves
live state in place.
Writes reach the backend one at a time. No write is sent while a reset's clear runs, and resets of
different sessions clear one at a time; a clear can still start while a write of another session is
in flight. A timed-out write or clear keeps running: until
it settles, no other call is sent, drains, flushes and session barriers reject with the
`PERSISTENCE_WRITE_TIMEOUT` of the oldest pending call, and session and global resets fail without
calling `clearSession` or `clearAll`, so retrying a reset never sends a second clear. `drainSession`
rejects only for a session that still has unsaved writes or owns a pending call; `clearAll` belongs to
every session. A timed-out write's real outcome is applied once, so a late success is never sent again
and a late failure stays retained. A timed-out clear's late outcome does not change the reset's
result: the reset stays failed and a retry clears again. Background draining resumes on the next flush
tick. A close that misses the deadline is one of the failures `stop()` rejects with;
an injected backend is still never closed. A timer cannot interrupt the synchronous SQLite driver,
so the deadline only takes effect for asynchronous backends such as File or an injected backend.
Size it for shutdown. `stop(timeoutMs)` splits its budget using one start time: the buffer flush
and the owned-backend close each get `min(persistenceWriteTimeout, floor(timeoutMs / 3))`, and the
wait for admitted requests, resets and the watcher teardown gets the rest. The CLI passes 14000 ms
at the default 30000 ms deadline, which at the default 5000 ms timeout is 4668 ms of waiting,
4666 ms of flush and 4666 ms of close. A wait that ends early leaves its unused time to the flush.
A longer timeout no longer stretches shutdown: each phase
stops at its own deadline. `stop()` with no argument keeps the unbounded wait and flush. A
`timeoutMs` that is not above 0 and at most 2147483647 rejects with a `RangeError` before anything
changes.

`persistenceMaxPendingThoughtsPerSession` limits the thought and backtrack writes one session may hold
unacknowledged, counting writes that failed terminally. At the limit a thought is rejected with
`PERSISTENCE_BACKLOG_FULL` before any history, branch, edge, outcome or suspension state changes, so
the same call can be retried with the same thought id. Other sessions are unaffected. A thought write
that fails terminally holds every later write of its session until it succeeds or the session is
reset, so durable history keeps accepted order. Each rejection retries the retained failures at once,
and timer and size-triggered drains retry them on a backoff capped at one minute, so the backlog clears
once the backend is back.

When a write cannot be saved, the server logs one line at level `error`. Look for
`Persistence write failed` on stderr:

```text
[2026-12-26T09:15:45.038Z] [ERROR] [SequentialThinking] Persistence write failed; it is kept and retried {"sessionId":"billing-review","kind":"thought","attempts":4,"heldWrites":50,"code":"ENOSPC","error":{"name":"Error","message":"ENOSPC: no space left on device, write","code":"ENOSPC"}}
```

`code` says what broke, for example `ENOSPC` or `SQLITE_FULL` for a full disk and `EACCES` for a missing
permission; `error` is the backend's error with its causes. `kind` is the write that failed: `thought`,
`backtrack`, `branch`, `edge` or `summary`. `heldWrites` counts the accepted writes of that session that
were waiting behind it when the line was written. They exist only in memory, so fix the cause before
you restart the process. The line appears once per failure: retries stay silent, whether they fail or
succeed, and in Streamable HTTP mode `GET /ready` shows how many writes still wait. The server puts no
thought text in this line; it prints the messages of a backend's errors, but none of their other
fields. A write that ran into `persistenceWriteTimeout` logs the warning `Persistence write timed out`
instead. Library callers find the same facts on `PersistenceDrainError`: `failures`, `heldWrites`, and
the first failure's `cause`. Its `withheldSessions` lists sessions whose queued writes are not sent
because their reset failed; only another reset, which discards the writes, ends that.

## Transports

Set `TRACELATTICE_TRANSPORT_TYPE` to pick one:

| Transport         | When to use            | Command                                                    |
| ----------------- | ---------------------- | ---------------------------------------------------------- |
| `stdio` (default) | Local MCP clients      | `tracelattice`                                             |
| `streamable-http` | Production deployments | `TRACELATTICE_TRANSPORT_TYPE=streamable-http tracelattice` |

The Streamable HTTP endpoint defaults to `POST /mcp` for JSON-RPC requests and supports stateful sessions via the `Mcp-Session-Id` header. `GET /mcp` is not allowed. The library also exposes `HttpTransport` for stateless JSON-RPC over HTTP, but the CLI does not select it with `TRACELATTICE_TRANSPORT_TYPE`.

In stateful mode only `initialize` opens a transport session, and its response carries the new `Mcp-Session-Id`. Send that header with every later request: a request without it receives HTTP 400 and opens nothing. The one exception is a request whose `params._meta` carries its own protocol context, `io.modelcontextprotocol/protocolVersion` (`2026-07-28`) and `io.modelcontextprotocol/clientCapabilities`. It gets its result without a transport session and runs under an owner that exists for that one request, so it can neither reach a thought session of another client nor continue one it started itself. All of these requests together count as one client, so they share its limit of thought sessions, and the server evicts their sessions first when it needs room. Clients that send only per-request metadata must use stateless mode to continue a thought chain.

Only stateful mode separates clients. A thought session belongs to the transport session that created it, and a request from another transport session gets `SESSION_ACCESS_DENIED`. `TRACELATTICE_SESSION_MAX_PER_OWNER` counts the thought sessions of each transport session separately, so a client that opens too many loses its own oldest one. Ownership does not survive a restart: thought sessions restored from persistence are refused to every stateful client, for appending and for resetting, and stay reachable only for requests without an owner. After a restart, stateful clients start a new `session_id`. Stateless requests have no owner, like stdio: this applies to Streamable HTTP with `TRACELATTICE_STREAMABLE_HTTP_STATEFUL=false` and to every `HttpTransport` request. Requests that name the same `session_id` build one history, clients are not isolated from each other, and anyone who can reach the server and knows a `session_id` can read, extend, or reset that thought session. The server does not treat the client address, `X-Forwarded-For`, or `clientInfo` as an identity, so authenticate callers in front of a stateless server.

Streamable HTTP also serves `GET /health` (liveness) and `GET /ready` (readiness). Both answer after Host validation and the shutting-down 503 but ahead of the per-client rate limiter, so an orchestrator polling them neither spends nor is rejected by the client budget. They still apply CORS origin validation and headers. With persistence disabled, `/ready` is `ok` with no components. With persistence enabled it probes the backend under a one second deadline: concurrent polls share one probe, a probe that timed out is joined until it settles, and a settled result is reused for one second. `/ready` answers 503 when the probe fails or times out, or when persistence is globally quarantined after a failed global reset. Otherwise it answers 200 and lists the quarantined session count (failed resets), the count of sessions awaiting an eviction retry, blocked session count, retained write failure count and pending thought count in the `persistenceBacklog` component details. A blocked session has later writes held behind a failed thought write. Those counts do not make the instance unready, because timer drains keep retrying retained failures on a capped backoff.

The rate limiter allows each client 100 requests per minute. By default a client is the address of its connection, and `X-Forwarded-For` is ignored, because anyone can send that header. Behind a reverse proxy every request then comes from the proxy, and all clients share one budget. Set `TRACELATTICE_TRUST_PROXY_HOPS` to the number of proxies in front of the server that append to `X-Forwarded-For` (`trustProxyHops` for the library's `HttpTransport`). With `1`, the last entry of the header is the client; with `2`, the one before it. If that entry is missing or is not an IP address, the address of the connection counts. Don't set more hops than you have proxies: clients could then choose the address they are counted under. The first request with an ignored header logs one warning.

> **Upgrading to 2.5.0:** earlier versions took the first entry of `X-Forwarded-For` from anyone, so a client could avoid the limit by changing it. If you run the server behind a proxy, set `TRACELATTICE_TRUST_PROXY_HOPS`. Otherwise all your clients share 100 requests per minute.

Streamable HTTP serves `GET /metrics` in the Prometheus text format (`text/plain; version=0.0.4`), in both stateful and stateless mode. It has the counters of the server that handles the thoughts: `sequentialthinking_thought_requests_total`, the thought and request durations, the active transport sessions, and the persistence call times per operation. Labels never contain a session id. The endpoint has no authentication and sits behind Host validation and the per-client rate limiter, so allow the host name your scraper uses in `TRACELATTICE_ALLOWED_HOSTS` and keep the port private. Stdio mode has no such endpoint.

The transport and the readiness check write to the same log as the server. A `/ready` check that finds a problem logs a warning with the state of each component, and a stop that has to close connections by force logs one too. A successful request adds no transport line at `info`. At `debug`, a new transport session is logged as `sha256:` and twelve digits, never as its `Mcp-Session-Id`, because that id is all a client needs to use the session.

Set all three transport-session retention variables or leave all three unset. Each must be a positive safe integer; the two timing values use milliseconds. With none set, transport sessions remain unbounded and live until shutdown. Retention settings are rejected with `TRACELATTICE_STREAMABLE_HTTP_STATEFUL=false`. At capacity, `initialize` receives HTTP 503 with JSON-RPC code `-32000`; no other request uses up capacity. After an idle session is swept, a request using its header receives HTTP 404 with code `-32001`; the client must re-initialize without the old `Mcp-Session-Id`. Sweeps skip sessions with accepted POSTs still in flight and don't change thought sessions (`session_id`), their history, ownership, or TTL handling.

In Streamable HTTP mode, the port, the retention values and `TRACELATTICE_TRUST_PROXY_HOPS` accept only unsigned decimal integers without leading zeros (except `0`), signs, whitespace, or trailing characters, and must be safe integers. `TRACELATTICE_STREAMABLE_HTTP_PORT` accepts 0 through 65535 and defaults to 9007. `TRACELATTICE_STREAMABLE_HTTP_SESSION_SWEEP_INTERVAL_MS` must be at most 2147483647, the largest timer delay Node and Bun honor. Invalid values, a partial retention set, or an unknown `TRACELATTICE_TRANSPORT_TYPE` stop CLI startup with exit code 1. Stdio ignores HTTP-only variables.

`TRACELATTICE_SHUTDOWN_DEADLINE_MS` is parsed for stdio and Streamable HTTP alike. It accepts a positive safe integer of at most 2147483647; zero, a malformed value, an empty string, or a larger value stops CLI startup with exit code 1 after stopping the already initialized server. The CLI shuts down on SIGHUP, SIGINT or SIGTERM, and in stdio mode also when stdin ends or when the client has closed stdout and a write to it fails. However many of these arrive, one shutdown runs. Signals are honored during startup too: the CLI lets the restore finish, closes what it opened, and exits with code 0 without serving a request; an initialization that outlives the budget ends with exit code 1. A hangup drains and exits like SIGTERM, also under `nohup`, so run a server that must outlive its terminal under a service manager or `setsid`. In Streamable HTTP mode a closed stdout does not stop the server. On shutdown the CLI gives the transport half of the budget as its stop timeout, which only accepted requests and answers still being sent can use up, then always stops the server with a fixed budget: the deadline minus that half and minus a reserve of a tenth of the deadline (at most 1000 ms), so 14000 ms at the default 30000, even when the transport stopped at once. A server that was still starting gets no more than its initialization left of the deadline. The server splits it into waiting, flush and close phases as described under `persistenceWriteTimeout`; the flush drains buffered writes and the close releases the File backend's writer lock. A phase that runs past its deadline is reported with a typed error. `SERVER_STOP_TIMEOUT` with `phase` `operations` means an admitted request or reset was still running; it is abandoned and can no longer change sessions or queue writes. `phase` `discovery` means the watcher stops or an accepted discovery refresh were still running. `phase` `flush` means writes were still queued, and no further write is sent. A close past its deadline is `PERSISTENCE_WRITE_TIMEOUT`. The flush and the close still run after an operations or discovery overrun, so writes already accepted from other sessions are saved and the lock is released, and the CLI exits with code 1 and those errors before the total deadline. A transport still waiting on an accepted request at that point is abandoned with a `TRANSPORT_STOP_TIMEOUT` failure. Every failure is reported and exits with code 1; a server stop that still outlives the total budget fails with `CLI_SHUTDOWN_TIMEOUT` at the deadline. A clean stop exits with code 0. Set the budget below your process supervisor's kill timeout.

### Session model

TraceLattice uses separate session concepts with separate identifiers:

- A **thought session** is the required `session_id` in every `sequentialthinking_tools` call. Callers choose an explicit named session, and each successful response echoes that identifier. The retired `__global__` value and omitted `session_id` are rejected. Library reads such as `getBranches(sessionId)` also require the thought session explicitly and never create one: an unknown name returns an empty result.
- An **MCP transport session** is the Streamable HTTP connection identified by the `Mcp-Session-Id` header. It controls transport state. Request-owner identity is a separate authorization context; neither supplies or replaces a thought `session_id`.
- An **all-session administration operation** is explicit. `resetAll()`, persistence `clearAll()`, and complete server shutdown intentionally act across every thought session. They are not fallback behavior for an omitted thought session.

`ConnectionPool` slots are an optional HTTP isolation layer and are separate from both thought sessions and MCP transport sessions.

Thought sessions have a 30-minute idle TTL, checked every five minutes, and can also be evicted for live-session capacity. Once eviction succeeds, ordinary access to that named session returns `SESSION_EXPIRED` instead of creating empty history. To start a fresh chain, use a new `session_id`, await an authorized `resetSession(sessionId)`, or submit a validated replacement thought with `reset_state: true`. Explicit reset deletes that session's durable data; it doesn't resume or rehydrate the old chain. Authorization runs before reset, and a failed or invalid reset doesn't reopen the session. See the [reliability contract](docs/reliability-contract.md#lifecycle-and-failure-semantics) for marker lifetime and ownership guarantees.

### Stateless HTTP library API

Import the stateless transport from the package root. The package does not expose transport internals or deep import paths.

```typescript
import {
	createHttpTransport,
	type HttpTransportOptions,
	type ITransport,
} from '@iworkforces/tracelattice';
import type { McpServer } from 'tmcp';

const options: HttpTransportOptions = {
	host: '127.0.0.1',
	port: 9108,
	path: '/messages',
};

export async function startHttpTransport(mcpServer: McpServer): Promise<ITransport> {
	const transport = createHttpTransport(options);
	await transport.connect(mcpServer);
	return transport;
}
```

Every request runs without an owner, so several requests can continue one thought session and clients are not isolated from each other. See [Transports](#transports).

Call and await `transport.stop(timeout)` during application shutdown. It joins accepted requests for up to `timeout` milliseconds (default 30000). Clients that are idle or have sent only part of a request do not hold it up; their connections are closed. A request that runs into the request timeout gets its error answer, and then its connection is closed as well. At the timeout it force-closes connections and settles from its own timer: it rejects with an error whose `code` is `TRANSPORT_STOP_TIMEOUT`, carrying `timeoutMs` and `abandonedRequests`, while accepted requests are still running, and resolves otherwise. A later `stop()` call starts a new bounded join. The package root also exports the typed errors its public API rejects with (`SequentialThinkingError`, `TransportStopTimeoutError`, `PersistenceWriteTimeoutError`, `PersistenceDrainError`, `SessionLifecycleClosedError`, `ServerStopTimeoutError`), plus `ERROR_CODES`, `isErrorCode`, and the `ErrorCode` and `ServerStopPhase` types. Test a rejection with `error instanceof TransportStopTimeoutError`, or compare `error.code` with `ERROR_CODES.TRANSPORT_STOP_TIMEOUT` (or call `isErrorCode(error, ERROR_CODES.TRANSPORT_STOP_TIMEOUT)`).

## Current v2 contract

TraceLattice exposes only the current API and persistence contract. There are no compatibility aliases or data import shims.

| Removed surface                                               | Current replacement                                                                                                                                                                  |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Omitted thought sessions or the retired `__global__` sentinel | Supply an explicit named `session_id` on every thought; use explicit all-session administration only when intentionally operating across every session                               |
| Unscoped persistence operations                               | `saveThoughtForSession`, `loadHistoryForSession`, `saveBranchForSession`, `deleteBranchForSession`, `loadBranchForSession`, `listBranchesForSession`, `clearSession`, and `clearAll` |
| Tool/skill-specific registry aliases                          | Canonical `add`, `remove`, `update`, `get`, `getAll`, `has`, and `getNames` methods                                                                                                  |
| Synchronous server/history clearing                           | Await `resetSession(sessionId)` or `resetAll()`                                                                                                                                      |
| Partial server cleanup                                        | Await `dispose()` to release the server and all container-owned resources                                                                                                            |
| Unprefixed environment variables                              | The `TRACELATTICE_*` variables documented above                                                                                                                                      |

The File backend holds the `.tracelattice-writer.lock` directory while it runs. Its `owner.json` marker records the host name, pid and a per-start token. If a process is killed without a clean shutdown, the next start takes over the lock only when the marker names a process on the same host (`os.hostname()`) that no longer exists (signal 0 fails with `ESRCH`), or when it names the pid of the starting process itself but was written before that process started. A server that is always pid 1 of its container therefore gets its data directory back after a SIGKILL or an out-of-memory kill, as long as the container keeps its hostname. A lock that this process took itself, in any thread or copy of the package, is refused. If the clock was set back between the two starts, the takeover waits until a start later than the marker time, and a Bun worker thread, which cannot tell when its process started, never takes over a lock with its own pid. Two live containers that share a hostname and a data directory are not detected: both servers can have pid 1, so the second takes the lock of the first. Give each container its own hostname or its own data directory. A live owner, an `EPERM` result, another or unreadable host, a legacy pid-only marker, an empty lock directory and a lock path that is not a directory still fail with `PERSISTENCE_OWNERSHIP`, and the message names the lock path and the recorded owner pid. Takeover is a single attempt at startup and never deletes the lock directory. When two starts race for the same stale lock, exactly one wins. The new owner then deletes orphaned `.snapshot.json.<pid>.<uuid>.tmp` files left by an interrupted write; any other unexpected entry still fails the v2 layout check.

File persistence accepts the strict v2 `snapshot.json` document. SQLite persistence accepts the exact v2 schema with its authoritative `schema_version` row. Invalid, unknown, or differently versioned storage fails closed; startup does not rewrite it. Backtrack support did not change File or SQLite from v2 and requires no migration or version bump.

## Precision behavior

### Calibration and evaluation limits

Calibration blends a raw confidence with the empirical outcome mean for its thought type. For `n` recorded outcomes of that type, `priorWeight = 10 / (10 + n)` and the blended value is `priorWeight * raw + (1 - priorWeight) * perTypeMean`. With no outcomes for a type, the empirical component has zero weight and calibration returns the raw confidence exactly.

Temperature fitting begins at 10 outcomes. It uses per-type leave-one-out blends, the fixed grid `[0.5, 0.75, 1, 1.25, 1.5, 2]`, and deterministic ties that retain `1` before grid order. Temperature is applied after the blend. Brier and ECE reported by `Calibrator.metrics()` always score the stored raw predictions and outcomes, not transformed holdout outputs.

The checked evaluation report separates deterministic structural validation and controlled raw and calibrated probability metrics. `natural_language_accuracy` is unmeasured. These checks do not judge factuality, guarantee better calibration, or promise that every individual confidence changes in one direction.

### Persistence, recovery, and backtracking

Library callers can supply their own backend with `createServer({ persistenceBackend })`. This skips the persistence factory and the configured backend, whether or not configured persistence is enabled. The package root exports the implementation types `PersistenceBackend`, `ThoughtData`, `Edge`, `Summary`, `SessionId`, `ThoughtId`, and `BranchId`, plus the restore-read types `PersistenceRestoreRead`, `PersistedSessionRecord`, and `PersistedBranchRecord`, as types only; deep imports aren't needed. Startup restore reads the injected backend unless `loadFromPersistence: false` is set.

An injected backend belongs to the caller. The server drains buffered writes before `stop()` or `dispose()` resolves, but never calls the backend's `close()`, including during startup-failure cleanup. The caller must close it after the awaited shutdown resolves. Factory-created backends are server-owned and closed exactly once.

SQLite selects its driver by runtime. Bun, including the packed `tracelattice` CLI, uses the built-in `bun:sqlite` module. Node uses the optional `better-sqlite3` package, which you must install yourself (`npm install better-sqlite3`). Neither runtime falls back to the other driver. A missing or failing driver stops startup with a `PersistenceCompatibilityError` naming the required driver. Startup creates the directory of `dbPath` when it is missing, and several processes can start together on the same new database.

`PersistenceBackend` requires `saveBacktrackForSession(sessionId, thought, targetThoughtId)`. Every custom backend must implement it. The operation atomically corrects every retained stable-ID copy of the target, appends the backtrack thought, and applies retention. There is no capability fallback; the ordinary persistence methods retain their existing contracts. A backend that refuses copies of a thought that differ must let `saveBranchForSession` mark the other stored copies of a thought that the saved branch holds as retracted, as the built-in backends do.

`PersistenceBackend` also requires `loadAllSessionsForRestore()`, which returns a `PersistenceRestoreRead`. Every custom backend must implement it. Startup restore calls `healthy()` and then this one method: no `listSessions`, per-session, or per-branch load. The result must come from one consistent view of storage and hold each session exactly once in ascending id order, with its history, branches (ascending by branch id), edges, and summaries. Its sessions are the same set `listSessions()` reports, including sessions that exist only through edges or summaries; with branch persistence disabled the branches are empty. Duplicate session or branch records are rejected as incompatible storage. The per-item loads remain on the interface for other callers, and restore does not fall back to them.

`saveThoughtsForSession(sessionId, thoughts)` is the only optional method. Implement it when saving is expensive however little changed, as in the File backend, which writes its whole file every time. It must append the thoughts in the given order, store all of them or none, and reject only when it stored nothing. The server then saves up to 500 queued thoughts of one session with one call. Without the method it saves them one at a time.

Startup File/SQLite restore reads supported retained durable records with provenance restrictions; it doesn't restore all transient auxiliary state. It repairs retained backtrack copies without writing the snapshot. Since 2.5.0 a backtrack is stored with the id of the thought it retracts (`backtrack_target_id`). The restore retracts that thought, or nothing if it is no longer stored. Backtracks from older versions name only a thought number, and the rules below are for them. The restore ignores a target when no earlier thought with its number is left, and rejects an ambiguous retained numeric target. Only thoughts admitted before a backtrack can make its target ambiguous, so a session that backs out of a step and reuses its number restarts normally. A thought that survives only in a branch counts as older than everything still in the history. A backtrack that survives only in a branch is resolved within that branch, because storage keeps no order between branches; a target in another branch was already marked when the backtrack was saved. Storage can hold several earlier thoughts with the number, for example when it keeps more history than the `maxHistorySize` the server ran with. The one already marked as retracted is then the target, because a backtrack is saved together with that mark. Versions before 2.2.0 did not save the mark; startup fails instead of guessing when several of their thoughts match and none is marked. If the target itself is no longer stored and exactly one other earlier thought has its number, the restore takes that thought for the target and shows it as retracted: storage doesn't tell the two apart without the id. That needs a server that ran with a smaller `maxHistorySize` than its storage keeps, or that was killed between two saves. An older version can still read a store that holds these ids, but it drops them from every thought it saves again. TTL and capacity eviction remove live state without deleting durable records, but ordinary access doesn't reload them. Evidence pruned from durable storage by retention or deleted by explicit reset cannot be recovered. With persistence disabled, state cannot resume across restart; process-local expiration markers are also lost on restart.

A thought carries `available_mcp_tools` or `available_skills` when the client sent that list with it, or when the last thought that carries the list is about to leave the history. `getHistory` therefore shows a list only on the thoughts that carry it, while every response shows the current lists. Startup restore takes each list from the newest stored thought that carries it.

Branches and revisions may legally reuse thought numbers. A numeric `verification_target` must uniquely identify a retained thought identity in the same session, so avoid reusing numbers when you intend unique numeric verification references. Targets may have any thought type. Recording a verification outcome requires an explicit result of `0` or `1` and a non-retracted target with confidence.

## Development

```bash
npm install
npm run dev              # MCP inspector (bunx @modelcontextprotocol/inspector dist/cli.js)
npm test                 # vitest run
npm run test:watch       # vitest watch
npm run test:coverage    # vitest run --coverage
npm run type-check       # tsc --noEmit
npm run lint             # eslint src/
npm run lint:fix         # eslint src/ --fix
npm run format           # prettier --write
npm run format:check     # prettier --check
npm run build            # rslib build + rsbuild build + postbuild-cli.mjs
npm run build:lib        # rslib build only
npm run build:cli        # rsbuild build + postbuild-cli.mjs
npm start                # bun dist/cli.js
```

## Architecture

```
src/
├── core/               # Domain logic
│   ├── graph/          # DAG edges: Edge, EdgeStore, GraphView
│   ├── evaluator/      # SignalComputer, Aggregator, PatternDetector, Calibrator
│   ├── compression/    # CompressionService, DehydrationPolicy, InMemorySummaryStore
│   ├── reasoning/      # OutcomeRecorder + strategies (Sequential, TreeOfThought, StrategyFactory)
│   └── tools/          # InMemorySuspensionStore (suspend/resume)
├── contracts/          # Shared interfaces and branded ID types (cross-module coupling point)
├── persistence/        # Session-scoped File v2, SQLite v2, and Memory sinks
├── transport/          # Streamable HTTP, HTTP JSON-RPC
├── di/                 # IoC container (20 services) + ServiceRegistry
├── registry/           # Tool/Skill discovery with frontmatter parsing and LRU cache
├── config/             # YAML + env var loading
├── cache/              # LRU+TTL discovery cache
├── logger/             # Structured logging (JSON/pretty)
├── pool/               # Multi-user session pool
├── metrics/            # Prometheus metrics
├── health/             # Aggregate health checking
├── watchers/           # File-system watchers for tool/skill discovery
├── context/            # Request context via AsyncLocalStorage
└── types/              # Shared type definitions
```

## License

MIT
