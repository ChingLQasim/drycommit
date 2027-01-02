# DryCommit Engineering Handoff

> **Updated**: 2026-12-27  
> **Project**: `DryCommit`  
> **License**: `MIT + No Capture License (MITNC-1.1)` (`SPDX-License-Identifier: LicenseRef-MITNC-1.1`)  
> **Positioning**: Two-Phase Action Rehearsal & Blast-Radius Control Engine for AI Agents  
> **Stack**: TypeScript (DSH Cordis plugin, core engine, local drivers, MCP gateway, React countersign UI) + Kotlin 2.4.21 / Java 21 enterprise kernel (Spring AI 2.1.1, LangChain4j 1.25.0, JSqlParser 5.4, Fabric8 8.0.0)

## 1. Status Summary

- **Milestone 1 (Complete)**: `@drycommit/core`, `@drycommit/driver-local`, `@drycommit/dsh-plugin` verified on `@deepseek-ai/dsh@0.3.0-rc.5`.
- **Milestone 2 (Complete)**: `jvm/` multi-module Gradle 9.9.3 build targeting Java 21 bytecode (`class major version 65`):
  - `jvm/drycommit-core-kt`: Zero-Jackson `CanonicalJson`, `PreStateMerkle`, HMAC-SHA256 `PlanVault`, `ThrashingCircuitBreaker`, Kotlin `dryCommitPolicy { ... }` DSL, and `DryCommitEngine`.
  - `jvm/drycommit-driver-preflight`: Declarative read-before-write `PreflightQueryDriver` + built-in JDK 21 `HttpEtagPreflightSpec` (`GET` probe + `If-Match` CAS commit).
  - `jvm/drycommit-driver-jdbc`: `SqlAstAnalyzer` (JSqlParser 5.4) + `JdbcSavepointDriver` (millisecond savepoint Before/After row images, immediate rollback, lock-free CAS commit).
  - `jvm/drycommit-driver-k8s`: `KubernetesClusterPort`, `Fabric8KubernetesClusterAdapter`, and `KubernetesDryRunDriver` (protected namespaces + `dryRun=All` + `resourceVersion` CAS checks).
  - `jvm/drycommit-spring-ai-starter`: `@HighRiskTool`, Spring AI `2.1.1` `DryCommitSpringAiToolkit`, LangChain4j `1.25.0` `DryCommitLangChain4jToolkit`, and Spring Boot `4.2.1` auto-configuration.
- **Milestone 3 (Complete)**:
  - `packages/console-ui` (`@drycommit/console-ui`): React 19 `<BlastRadiusCard />` and `<CountersignConsole />` component library + browser-clean standalone Vite bundle (`dist-web/`) with live SSE queue and offline Receipt Inspector.
  - `packages/mcp-gateway` (`@drycommit/mcp-gateway`): Zero-code MCP proxy server & CLI (`drycommit-mcp-gateway`) wrapping arbitrary upstream stdio/in-memory MCP servers with untouched schemas (`N + 1` via `commit_staged_plan`), automatic read-before-write preflight pairing, `dryRun` flag probing, local CoW/FS driver delegation, thrashing circuit breaker, and built-in localhost HTTP/SSE countersign server serving `@drycommit/console-ui`.
  - Verified with 28/28 TypeScript unit, React DOM, MCP integration, and real stdio OS pipe E2E tests.

## 2. Five Non-Negotiable Design Invariants

1. **Zero Schema Bloat**: Keep business tool schemas untouched; register only one global commit meta-tool (`commit_staged_plan(planToken, justification)`).
2. **Cryptographic Binding & Pre-State Fingerprinting (Anti-TOCTOU)**: `commit_staged_plan` accepts zero business parameters. Tokens bind `(sessionId, toolName, canonicalJson(lockedArgs), merkleRoot(preStateFingerprints), expiresAtEpochMs)` with HMAC-SHA256 (cross-language parity verified by golden test vector across TypeScript and Kotlin). Pre-state fingerprints are verified before human review and immediately before applying changes (`DC_ERR_STATE_DRIFT_CONFLICT` on drift).
3. **Observation over Hard-Deny**: Phase 1 intercepts return non-error tool results (`isError: false`, `executionPhase: "REHEARSAL_ONLY_NOT_COMMITTED"`) carrying the structured `RehearsalReceipt` JSON.
4. **Zero Long-Held Locks & Copy-on-Write Isolation**: Rehearsals run in isolated CoW/shadow workspaces, millisecond rolled-back JDBC savepoints, or read-only dry-run probes. Local commits apply deterministic staged artifacts rather than re-running shell scripts.
5. **Thrashing Circuit Breaker**: Consecutive `HARD_BLOCKED` attempts reaching `maxRehearsalAttempts` (default `3`) open the session circuit (`DC_ERR_THRASHING_CIRCUIT_OPEN`) and short-circuit subsequent high-risk calls without spawning sandboxes.

## 3. Verified Toolchain & Compatibility Notes

- **DSH `0.3.0-rc.5`**: Uses `tools/execute` (schema-valid placeholder `value`) + `tools/post-execute` (`{ kind: 'accept', content }`) for exact `RehearsalReceipt` injection; `userQuestions` `plan-review` intent for Markdown blast-radius countersign with free-text rejection feedback; macOS APFS `COPYFILE_FICLONE` + `sandbox-exec` isolation.
- **JVM (`Gradle 9.9.3` / `Kotlin 2.4.21` / `Java 21` bytecode)**: `drycommit-core-kt` has zero Jackson dependency so Spring AI `2.1.1` (Jackson 3 `tools.jackson.*`) and LangChain4j `1.25.0` (Jackson 2 `com.fasterxml.jackson.*`) coexist cleanly without classpath conflicts.

- **MCP Gateway (`@drycommit/mcp-gateway` / `@modelcontextprotocol/sdk@1.32.3`)**: Reserves `stdout` strictly for MCP JSON-RPC frames; all CLI diagnostics and HTTP console URLs log to `stderr` (never printing raw auth tokens). Policy JSON configs and `re:` regexes are validated and pre-compiled at startup (`validateAndCompilePolicy`). Built-in review server binds to `127.0.0.1` by default, requires `--console-token` / `DRYCOMMIT_CONSOLE_TOKEN` for non-loopback hosts (literal `127.0.0.1`, `localhost`, `::1`, `[::1]` only), leaves `GET /api/health` unauthenticated for liveness probes, protects all other `/api/*` endpoints with constant-time Bearer auth, issues short-lived single-use SSE tickets via `POST /api/events/ticket` (preventing master token exposure in SSE query strings), emits `review-removed` SSE events on history pruning, bounds both finalized history (`maxHistoryItems`, default `200`) and active pending reviews (`maxPendingItems`, default `100`, with expiry timers re-checking `expiresAtEpochMs` on wakeup to support TTLs exceeding `2^31 - 1` ms and resolving pending waiters to `EXPIRED`), and serves `@drycommit/console-ui`'s browser-clean `dist-web/` bundle alongside `/api/health`, `/api/reviews`, `/api/events`, and `POST /api/reviews/:planToken/decision` (HTML served with `Referrer-Policy: no-referrer`).
- **BashCoW Degraded Mode (`@drycommit/driver-local`)**: Without OS write isolation (`sandbox-exec` on macOS or `bwrap` on Linux), `BashCowDriver` blocks out-of-workspace writes, dynamic redirections, and all script interpreters, nested shells, and indirect launchers (including read-only or workspace-local invocations) before spawning, warns explicitly that kernel write isolation is absent, and forces `NEEDS_HUMAN_COUNTERSIGN` (`HIGH`). Set `requireWriteIsolation: true` to fail closed (`HARD_BLOCKED`) when no write-isolation sandbox is available.
- **Fail-Closed Countersign & Anti-Replay**: Across `@drycommit/dsh-plugin`, `@drycommit/mcp-gateway`, and `DryCommitEngine.kt`, missing countersign channels fail closed with `DC_ERR_HUMAN_REJECTED`, and commit failures occurring after mutation begins invalidate the token to prevent duplicate side effects. `PlanVault` (TS & Kotlin) protects `COMMITTING` records from quota eviction and `pruneExpired()`, and skips eviction callbacks on `CONSUMED` records.
- **Canonical JSON Parity**: Kotlin `CanonicalJson.formatJsNumber` aligns with ECMA-262 `Number::toString` for normal doubles, standard thresholds (`1e+21`, `1e-7`, `-0.0` -> `0`, `2^63`, `Double.MAX_VALUE`, `Double.MIN_NORMAL`), and explicit `Double.MIN_VALUE` normalization (`5e-324`), verified by matching golden vectors in both `core.test.ts` and `CoreParityAndVaultTest.kt`. Exotic subnormal shortest-digit tie-breaking delegates to the host JVM's `Double.toString` and is not guaranteed byte-identical to JS.
- **Console UI (`@drycommit/console-ui` / React 19 / Vite 8)**: Imports only types from `@drycommit/core` so the standalone browser bundle stays completely free of Node built-in modules (`node:crypto`, `node:path`), validates incoming `/api/reviews` and SSE payloads before rendering, handles `review-removed` events to prevent ghost entries, supports Bearer authentication (HTTP `401` prompt + `#token=<token>` hash handoff scrubbed into `sessionStorage`), exchanges tokens via `POST /api/events/ticket` before opening `EventSource`, transitions to `live` only on SSE `open`/`snapshot` (or REST-only mode), aborts hanging REST/ticket requests after 10s (and on cleanup), guards SSE `connecting` with a 15s watchdog (paired with `X-Accel-Buffering: no` on `/api/events`), and automatically reconnects with exponential backoff (2s–30s, displaying retry delay copy) across REST, REST-only, ticket, and SSE errors (excluding `401`) without downgrading transient ticket failures to `?token=`.

## 4. Roadmap Status

- Milestones 1, 2, and 3 are complete and verified. Next candidates include npm/Maven package publishing automation, optional persistent `PlanVault` adapters, and additional framework integrations.
