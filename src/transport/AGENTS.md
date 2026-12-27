# TRANSPORT MODULE

**Updated:** 2026-11-12
**Parent:** ../AGENTS.md

## OVERVIEW

MCP HTTP channels. Contract is `ITransport` in `src/contracts/transport.ts`: `kind`, `connect`, `stop`, `clientCount`, `isShuttingDown`, `serverUrl`.

## FILES

```
transport/
├── BaseTransport.ts            # host allowlist, CORS, rate limit, health
├── StreamableHttpTransport.ts  # ~923L production MCP path (not a lib export)
├── HttpTransport.ts            # stateless JSON-RPC; library export; CLI does not select it
├── HttpHelpers.ts              # readRequestBody, parseJsonRpcBody + shared writers
└── HttpRequestLifecycle.ts     # PreDispatchTracker + AcceptedWorkTracker + ConnectionTracker + ResponseFinalizer
```

## TRANSPORTS

| Class | Endpoints | Mode | CLI |
|-------|-----------|------|-----|
| `StreamableHttpTransport` | POST `/mcp` | stateful **default true**; `Mcp-Session-Id`; GET `/mcp` is **405** | `TRACELATTICE_TRANSPORT_TYPE=streamable-http` |
| `HttpTransport` | POST `/messages` | always stateless | **not** selected |

Shared GET: `/health`, `/ready`, `/metrics`.

`HttpTransport` labels `http_transport_requests_total` (`transport`, `method`, `path`) and `http_transport_request_duration_seconds` (`transport`, `path`) through `_requestLabels`, before the Host check, so refused requests count too. `path` is `/health`, `/ready`, `/metrics` or the configured endpoint path, each without its query string, and `other` for every other path. `method` is `GET`, `POST`, `OPTIONS` or `other`. Never put a raw URL or method into a label: clients choose them, and every new value is a series that stays for the life of the process. `StreamableHttpTransport` metrics have no request labels.

`StreamableHttpTransport` order: metrics → Host check → shutdown 503 → **`/health` + `/ready`** → rate limit → CORS → `/metrics` → `/mcp`. Probes sit ahead of the limiter so orchestrator polling neither spends nor is rejected by the client budget; they still get CORS validation and headers. The library `HttpTransport` order is unchanged (probes stay behind its limiter).

Never log an `Mcp-Session-Id`: it opens the session. `loggableSession(id)` in `StreamableHttpTransport.ts` gives the form for the log, a digest with a colon that `SESSION_ID_PATTERN` refuses. Lines written per session or per request belong at `debug`, through `this.log(level, message, meta)`. `src/cli.ts` passes the container's `Logger` and `Metrics` to the transport and the `HealthChecker`; never create a second one there.

## SHARED BASE

- Host allowlist (`TRACELATTICE_ALLOWED_HOSTS`)
- CORS preflight + headers
- 100 req/min per client IP. The IP is the socket address; `trustProxyHops` (`TRACELATTICE_TRUST_PROXY_HOPS`, default 0) takes the n-th `X-Forwarded-For` entry from the right instead, if it is an IP address. Never read the header from the left: the client writes those entries. `checkRateLimit` looks only at the caller's own entry; the unref'd interval removes expired ones. The table holds 10,000 clients under keys of at most 64 characters, and a cut key counts every value that starts with it as one client. A full table forgets the client with the oldest window that is still under its limit. Clients over their limit stay blocked, and only a table full of them refuses new clients
- 10MB body, 30s request timeout
- JSON-RPC via `parseJsonRpcBody(body)` (`safeParse(JsonRpcRequestSchema, raw)`) — never `JSON.parse` as typed RPC. An invalid request gets at most one problem per envelope field, built from the schema: never put Valibot issues, messages, or paths in an answer, because they quote the request. Error answers take their id from `echoableRequestId` (number, or string up to 256 characters, else `null`)
- `PreDispatchTracker` + `AcceptedWorkTracker` so `stop()` aborts pre-body work then joins in-flight POSTs until its timeout
- `ConnectionTracker` knows the unsent answers of every socket. `admit` runs first in the request callback and refuses requests on a connection that is being closed. After a request timeout the connection is closed once its answers are sent: the server ends its side and destroys the socket 500 ms later if the client keeps it open, because an immediate destroy resets the connection and can lose the answer

## NOTES

- Factories: `createStreamableHttpTransport()`, `createHttpTransport()`. Lib exports only `HttpTransport` / `createHttpTransport`.
- Stateful StreamableHTTP keys sessions by `Mcp-Session-Id`. `_resolveSession` decides from the method and `_meta` before anything is created: only `initialize` opens a session (`_openSession`, 503 at capacity); a header-less request whose `_meta` has any `io.modelcontextprotocol/*` per-request key runs without one and tmcp validates it (`-32602`/`-32022` become HTTP 400); every other header-less request is 400. Tests must open their session with `initialize`.
- Idle reaper is **opt-in**: `maxSessions` + `sessionIdleTimeoutMs` + `sessionSweepIntervalMs` must all be set together. CLI passes all three when `TRACELATTICE_STREAMABLE_HTTP_MAX_SESSIONS`, `TRACELATTICE_STREAMABLE_HTTP_SESSION_IDLE_TIMEOUT_MS`, and `TRACELATTICE_STREAMABLE_HTTP_SESSION_SWEEP_INTERVAL_MS` are set. `src/config/CliTransportConfig.ts` parses them and rejects partial sets or stateless retention. With none set, sessions live until `stop()`.
- `stop(timeout = 30000)` closes `PreDispatchTracker` then joins `_acceptedWork` until the timeout. Do not drop in-flight POSTs before it. At the timeout the transport's own ref'd timer (`boundStop`) force-closes connections and settles, not `closeAllConnections()` or `server.close`: it rejects with `TransportStopTimeoutError` (`timeoutMs`, `abandonedRequests` = `_acceptedWork.size`) while accepted work is pending and resolves otherwise. A rejected stop clears the memo, so a later `stop()` starts a new bounded join. No timer is armed when the server is not listening and no accepted work is pending. Cancel reasons: `peer` | `shutdown` | `timeout`.
- What `stop()` closes at once: every connection without an unsent answer, so silent, idle and half-sent-header clients and refused uploads. A half-sent body gets its 503 first and is gone within 500 ms. What it waits for: accepted POSTs, running `/ready` checks and answers that are not completely sent yet; the last answer of such a connection carries `Connection: close`. `server.close()` would cut an answer that is written but still being sent, so `closeServer` calls it after those and refuses new connections meanwhile (Bun 1.4.2 reports such answers as sent too early, so there they are still cut). Do not use `closeIdleConnections()` for this: it leaves half-sent requests open. Never call `closeAllConnections()` before the timeout.
- `ConnectionPool` is unused here. Do not wire it in.
- `HealthChecker` feeds `/health` + `/ready`. Readiness is 200 only for `ok`; any other status is 503. The CLI injects one. Keep probe routing in the `_isProbeRoute`/`_serveProbe` helpers and keep non-probe requests synchronous up to the body read.
- ALS owner: stateful Streamable = `Mcp-Session-Id`, or a fresh one per request (`createOneOffOwner`) when only per-request metadata came; `SessionManager` counts all of those as one client and evicts their sessions first. Stateless Streamable and every `HttpTransport` request run with a `requestId` and no owner, so one `session_id` spans requests and clients are not isolated from each other. Never derive an owner from the remote address, `X-Forwarded-For`, or `clientInfo`. Stdio never wraps ALS.

## FORBIDDEN

- `transport → core`, `transport → registry`.
- **Known exception:** `BaseTransport` imports `SESSION_ID_PATTERN` and `MAX_SESSION_ID_LENGTH` (100) from `core/ids.ts`. Do not add more core imports. `asSessionId` stays in `contracts/ids.ts`.
