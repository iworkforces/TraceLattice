# PACKED-CLI RELEASE SCRIPTS

**Parent:** ../AGENTS.md

## OVERVIEW

Packed-CLI release pipeline. Not `src/`. Builds the publishable CLI artifact: Bun shebang, pack, runtime smoke, cleanup. CD `publish` ships that artifact and does not build again.

## STRUCTURE

```
scripts/
├── postbuild-cli.mjs              # After rsbuild: inject shebang + chmod
├── verify-packed-cli.mjs          # npm run verify:packed entry
├── validate-release-receipt.mjs   # Receipt contract; CD runs this CLI
├── packed-cli-package.mjs         # npm pack + required-file / export / contract checks
├── current-contract.mjs           # Source/build/packed bans for retired or implicit contracts
├── packed-library-api.mjs         # Installed package-root runtime + declaration consumer
├── packed-cli-runtime.mjs         # Packed bin: sessions, shutdown, SQLite restore, File lock reclaim, HTTP ownership and stop
└── packed-cli-cleanup.mjs         # PackedCliError + temp-root removal
```

## PIPELINE

1. `npm run build` → rslib + rsbuild + `node scripts/postbuild-cli.mjs`.
2. `postbuild-cli.mjs` injects `#!/usr/bin/env bun` (if missing) and `chmod 755 dist/cli.js`.
3. `verify-packed-cli.mjs` checks source/build contracts, packs and installs, checks the installed artifact, runs library and CLI runtime checks, then writes the receipt + `SHA256SUMS`.
4. `--package-dir` is the package root to pack. `TRACELATTICE_PACK_OUTPUT_DIR` (missing or empty) keeps the tarball, `verification.json`, and `SHA256SUMS`. CI sets `TRACELATTICE_SOURCE_SHA`.

## CI / CD

- CI job `packed-cli`: Node **26** + Bun **1.4.2** asserted (`test "$(bun --version)" = "1.4.2"`).
- Uploads artifact `tracelattice-release-${{ github.sha }}` from `TRACELATTICE_PACK_OUTPUT_DIR`.
- CD `gates` re-runs CI, and that job builds. `publish` (Node 24) checks `SHA256SUMS`, runs `validate-release-receipt.mjs`, then `npm publish <tarball> --ignore-scripts --provenance` unless that version is already on npm.

## TESTS

Policy locks live in `src/__tests__/release/` (see that AGENTS.md): pack artifact, gate scripts, receipt validator, CI/CD workflows, SSE resurrection, Vitest authority.

## CONVENTIONS

- Do **not** change the shebang to `node`. Packed CLI is Bun.
- `postbuild-cli.mjs` is the only writer of `dist/cli.js` shebang. Do not bake it into rsbuild.
- Scripts are Node ESM (`.mjs`). Runtime under test is the packed Bun bin.
- `PackedCliError` carries `code` + stage flags (`packSucceeded`, `installSucceeded`). Cleanup failures append; they do not swallow the primary error.
- Required pack files: `dist/cli.js`, `dist/lib.js`, `dist/lib.d.ts`, `package.json`.
- Current-contract scans exclude source tests and scope camel-case thought-session patterns to thought APIs, so negative fixtures and transport/pool session contracts do not trip the gate.
- Source, build, and installed-package checks reject `GLOBAL_SESSION_ID`, optional public thought-session declarations, and implicit session fallbacks. The legitimate validator rejection of the `__global__` literal is proved behaviorally by the packed CLI.
- Packed library consumers call `processThought` with a required named session and `getBranches(sessionId)`. Packed CLI checks require the successful response to echo that session and require omitted / retired sessions to return errors.

## NOTES

- `verify:packed` is a hard release gate alongside `verify:library` and `verify:native`.
- Receipt schemaVersion 1: sourceSha, tarball, packedFiles, version checks, explicit-session protocol checks, shutdown checks, sqliteCheck (write, restoredVerification, missingTargetRejected), fileLockCheck (durableWrite, lockHeld, liveOwnerRejected, killedOwnerReclaimed, restoredThought), and httpCheck (appendDenied, resetDenied, ownerHidden, ownerHistoryKept, perOwnerLimit, statelessChain, thoughtsCounted, stalledClientsClosed).
- Installed omit-dev Bun CLI checks SQLite restoration across two processes, with a missing verification target as a negative control.
- File lock check: poll `snapshot.json` (bounded) until the thought is durable, require the lock, require a competitor to exit 1 naming the lock path and the owner pid, SIGKILL the owner, then restart on the same data dir and prove the restored thought.
- HTTP check: two clients on one stateful server with `TRACELATTICE_SESSION_MAX_PER_OWNER=1`, then a stateless server, then a server that has to stop on SIGTERM while one client has sent half of its headers and one half of its body. Only the bundle can break ownership, and only this check stops a real Bun server, so source tests do not replace them. A stalled client must not complete a request first, because the runtime closes keep-alive connections by itself after a few seconds. Reuse `withHttpCli`, `openHttpClient`, `postMcp` and `sendHttpThought` for further HTTP checks.
- `stderrCheck` (unreadCalls, dropsReported, startupErrorComplete): this Node process pauses the stderr pipe of the installed CLI and sends thousands of long thoughts at level `debug`, then a ping. A Bun parent would drain the pipe by itself and hide a blocked CLI.
- `drainCheck` (hangup, closedStdout): with a flush interval longer than the check, SIGHUP and a closed stdout each have to end in exit 0, the accepted thought on disk and no writer lock.
- Keep `packed-cli-*.mjs` free of `src/` imports. Tests reach them by filesystem path.
