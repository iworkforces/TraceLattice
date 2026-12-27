# LOGGER MODULE

**Updated:** 2026-09-22
**Parent:** ../AGENTS.md

## OVERVIEW

Structured logging to **stderr**. **Never write stdout** — MCP owns it.

## FILES

```
logger/
├── StructuredLogger.ts  # Logger interface + StructuredLogger
├── LogLineWriter.ts     # non-blocking stream writer with a byte limit and a drop count
├── LogValue.ts          # toLogValue(): copies metadata for JSON.stringify (errors, circular values)
└── NullLogger.ts        # no-op (tests / fallbacks)
```

## API

```
debug / info / warn / error(message, meta?)
setLevel(level)
getLevel()
```

`createChild(context: string)` is on `StructuredLogger` and `NullLogger`, **not** on `Logger`. Do not widen `Logger` so watcher no-ops can omit it. There is no `child({ ...meta })`.

Depend on the `Logger` interface, not `StructuredLogger`. DI key is `Logger`.

`LogLevel`: `debug < info < warn < error`.

`flushLogs(timeoutMs)` waits, up to the timeout, until stderr took every line logged so far. Call it before `process.exit()`, which drops lines the reader has not taken.

## MODES

- Pretty is the default (`pretty ?? true`): `[timestamp] [LEVEL] [context] message {meta}` on stderr. Not Chalk.
- JSON when `pretty: false`. `meta` stays nested. `TRACELATTICE_PRETTY_LOG=false` is the only env value that turns pretty off.

## NOTES

- Every line auto-injects `getRequestId()` from ALS (`RequestContext`) when a request is active.
- All loggers of the process share one `LogLineWriter` on `process.stderr` (limit `MAX_PENDING_LOG_BYTES`), so `rsbuild.config.ts` keeps `StructuredLogger` external: a copy inside `dist/cli.js` would have its own writer.
- Never log with `console.error`: under Bun it blocks the process or cuts lines when the stderr pipe is full. Lines over the limit are dropped; one line with `{ dropped }` follows once half of the limit is free.
- Tests capture lines with `captureLogLines()` or `holdLogLines()` from `src/__tests__/helpers/stderrLines.ts`, not with a spy on `console.error`.
- `NullLogger` implements the same surface, including `createChild`.
- Watcher no-op loggers omit `createChild` — keep them local, do not widen `Logger` for that.
- Pass the `Error` itself in `meta` (`{ error }`); the logger writes name, message, code, cause and inner errors, and stacks only at level `debug`. Metadata never makes a call throw. Plain JSON metadata must stay byte-identical to `JSON.stringify`.
- Child inherits parent level + pretty; `setLevel` on a child is independent.
