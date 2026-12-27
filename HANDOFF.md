# DryCommit Engineering Handoff

> **Updated**: 2026-12-27  
> **Project**: `DryCommit`  
> **License**: `MIT + No Capture License (MITNC-1.1)` (`SPDX-License-Identifier: LicenseRef-MITNC-1.1`)  
> **Positioning**: Two-Phase Action Rehearsal & Blast-Radius Control Engine for AI Agents  
> **Stack**: TypeScript (DSH Cordis plugin, core engine, local drivers) + Kotlin 2.4.21 / Java 21 enterprise kernel (Spring AI 2.1.1, LangChain4j 1.25.0, JSqlParser 5.4, Fabric8 8.0.0)

## 1. Status Summary

- **Milestone 1 (Complete)**: `@drycommit/core`, `@drycommit/driver-local`, `@drycommit/dsh-plugin` verified on `@deepseek-ai/dsh@0.3.0-rc.5` (19/19 unit & real-DSH E2E tests passing).
- **Milestone 2 (Complete)**: `jvm/` multi-module Gradle 9.9.3 build targeting Java 21 bytecode (`class major version 65`):
  - `jvm/drycommit-core-kt`: Zero-Jackson `CanonicalJson`, `PreStateMerkle`, HMAC-SHA256 `PlanVault`, `ThrashingCircuitBreaker`, Kotlin `dryCommitPolicy { ... }` DSL, and `DryCommitEngine`.
  - `jvm/drycommit-driver-preflight`: Declarative read-before-write `PreflightQueryDriver` + built-in JDK 21 `HttpEtagPreflightSpec` (`GET` probe + `If-Match` CAS commit).
  - `jvm/drycommit-driver-jdbc`: `SqlAstAnalyzer` (JSqlParser 5.4) + `JdbcSavepointDriver` (millisecond savepoint Before/After row images, immediate rollback, lock-free CAS commit).
  - `jvm/drycommit-driver-k8s`: `KubernetesClusterPort`, `Fabric8KubernetesClusterAdapter`, and `KubernetesDryRunDriver` (protected namespaces + `dryRun=All` + `resourceVersion` CAS checks).
  - `jvm/drycommit-spring-ai-starter`: `@HighRiskTool`, Spring AI `2.1.1` `DryCommitSpringAiToolkit`, LangChain4j `1.25.0` `DryCommitLangChain4jToolkit`, and Spring Boot `4.2.1` auto-configuration.

## 2. Five Non-Negotiable Design Invariants

1. **Zero Schema Bloat**: Keep business tool schemas untouched; register only one global commit meta-tool (`commit_staged_plan(planToken, justification)`).
2. **Cryptographic Binding & Pre-State Fingerprinting (Anti-TOCTOU)**: `commit_staged_plan` accepts zero business parameters. Tokens bind `(sessionId, toolName, canonicalJson(lockedArgs), merkleRoot(preStateFingerprints), expiresAtEpochMs)` with HMAC-SHA256 (cross-language parity verified by golden test vector across TypeScript and Kotlin). Pre-state fingerprints are verified before human review and immediately before applying changes (`DC_ERR_STATE_DRIFT_CONFLICT` on drift).
3. **Observation over Hard-Deny**: Phase 1 intercepts return non-error tool results (`isError: false`, `executionPhase: "REHEARSAL_ONLY_NOT_COMMITTED"`) carrying the structured `RehearsalReceipt` JSON.
4. **Zero Long-Held Locks & Copy-on-Write Isolation**: Rehearsals run in isolated CoW/shadow workspaces, millisecond rolled-back JDBC savepoints, or read-only dry-run probes. Local commits apply deterministic staged artifacts rather than re-running shell scripts.
5. **Thrashing Circuit Breaker**: Consecutive `HARD_BLOCKED` attempts reaching `maxRehearsalAttempts` (default `3`) open the session circuit (`DC_ERR_THRASHING_CIRCUIT_OPEN`) and short-circuit subsequent high-risk calls without spawning sandboxes.

## 3. Verified Toolchain & Compatibility Notes

- **DSH `0.3.0-rc.5`**: Uses `tools/execute` (schema-valid placeholder `value`) + `tools/post-execute` (`{ kind: 'accept', content }`) for exact `RehearsalReceipt` injection; `userQuestions` `plan-review` intent for Markdown blast-radius countersign with free-text rejection feedback; macOS APFS `COPYFILE_FICLONE` + `sandbox-exec` isolation.
- **JVM (`Gradle 9.9.3` / `Kotlin 2.4.21` / `Java 21` bytecode)**: `drycommit-core-kt` has zero Jackson dependency so Spring AI `2.1.1` (Jackson 3 `tools.jackson.*`) and LangChain4j `1.25.0` (Jackson 2 `com.fasterxml.jackson.*`) coexist cleanly without classpath conflicts.

## 4. Next Milestone

- **Milestone 3 (Planned)**:
  - `packages/mcp-gateway` (`@drycommit/mcp-gateway`): zero-code proxy wrapping arbitrary third-party MCP servers with two-phase rehearsal.
  - `packages/console-ui`: React `<BlastRadiusCard />` and standalone human countersign console.
