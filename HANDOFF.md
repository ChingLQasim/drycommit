# DryCommit Engineering Handoff

> **Updated**: 2026-12-27  
> **Project**: `DryCommit`  
> **Positioning**: Two-Phase Action Rehearsal & Blast-Radius Control Engine for AI Agents  
> **Stack**: TypeScript (DSH Cordis plugin, core engine, local drivers, future MCP gateway & UI) + planned Kotlin 2.x / Java 21 enterprise engine

## 1. Status Summary

**Milestone 1 (`@drycommit/core`, `@drycommit/driver-local`, `@drycommit/dsh-plugin`) is implemented and verified on `@deepseek-ai/dsh@0.3.0-rc.5`.**

Key packages:

- `packages/core-ts` (`@drycommit/core`): `drycommit/v1` protocol types, `canonicalJson`, SHA-256 Merkle root, HMAC-bound `PlanVault`, `ThrashingCircuitBreaker`, bounded unified diff engine, comment-aware top-level symbol drop analyzer.
- `packages/driver-local-ts` (`@drycommit/driver-local`): compound shell & tool risk classifier, `git-inspector`, `BashCowDriver`, `FsGuardDriver`, `CliDryRunDriver`.
- `packages/dsh-plugin` (`@drycommit/dsh-plugin`): self-contained ESM Cordis bundle (`tsup` bundles `@drycommit/core` and `@drycommit/driver-local`, leaving zero unpublished runtime dependencies).

## 2. Five Non-Negotiable Design Invariants

1. **Zero Schema Bloat**: Keep business tool schemas untouched; register only one global commit meta-tool (`commit_staged_plan(planToken, justification)`).
2. **Cryptographic Binding & Pre-State Fingerprinting (Anti-TOCTOU)**: `commit_staged_plan` accepts zero business parameters. Tokens bind `(sessionId, toolName, canonicalJson(lockedArgs), merkleRoot(preStateFingerprints), expiresAtEpochMs)` with HMAC-SHA256. Pre-state fingerprints are verified before human review and immediately before applying changes (`DC_ERR_STATE_DRIFT_CONFLICT` on drift).
3. **Observation over Hard-Deny**: Phase 1 intercepts return non-error tool results (`isError: false`, `executionPhase: "REHEARSAL_ONLY_NOT_COMMITTED"`) carrying the structured `RehearsalReceipt` JSON.
4. **Zero Long-Held Locks & Copy-on-Write Isolation**: Rehearsals run in isolated CoW/shadow workspaces or read-only dry-run probes. Local commits apply deterministic staged artifacts rather than re-running shell scripts.
5. **Thrashing Circuit Breaker**: Consecutive `HARD_BLOCKED` attempts reaching `maxRehearsalAttempts` (default `3`) open the session circuit (`DC_ERR_THRASHING_CIRCUIT_OPEN`) and short-circuit subsequent high-risk calls without spawning sandboxes.

## 3. Verified DSH `0.3.0-rc.5` Integration Details

- **Bundle Manifest**: `package.json` declares `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`, `"engines": { "dsh": ">=0.2.2-rc.1 <1.0.0-0" }`, and exports `"./package.json"`.
- **Runtime Dependencies**: Uses `@deepseek-ai/cordis` (`~4.2.1`) and `@deepseek-ai/schemastery` (`~3.20.1`) so `dsh --dump-config-schema` recognizes the native config schema.
- **Output-Schema-Safe Receipt Injection**: DSH's `ToolExecutionPipeline.normalizeDispatchResult()` validates non-canonical success `value` returned from `tools/execute` against the intercepted tool's `output.schema` and re-renders `content`. DryCommit synthesizes a schema-valid placeholder `value` in `tools/execute` and overrides `content` with the exact `RehearsalReceipt` JSON inside `tools/post-execute` via `{ kind: 'accept', content }`.
- **Human Countersign**: Primary path uses `ctx.get('userQuestions')?.ask(...)` with `intent: { kind: 'plan-review', approve: 'Approve & Commit', callId }`, supporting full Markdown blast-radius detail and free-text rejection feedback regardless of `approval.policy === 'never'`. Fallback path uses `tools/pre-execute` `{ kind: 'ask', reason, displayReason }` with `ctx.get('approval')`.
- **TOCTOU Before Prompting**: Pre-state fingerprints are always verified before prompting a human reviewer so stale plans fail fast with `DC_ERR_STATE_DRIFT_CONFLICT`.
- **macOS Isolation**: `BashCowDriver` probes APFS clone (`COPYFILE_FICLONE`) and `/usr/bin/sandbox-exec` availability (canonicalizing temp paths with `fs.realpath`), applying a Seatbelt profile with `(deny network*)` and `(deny file-write*)` except the rehearsal temp root, `/dev/null`, and `/dev/tty`. Newly created escaping symlinks are rejected as `HARD_BLOCKED`. Heavy read-only directories (`node_modules`, `.git/objects`, etc.) are symlinked rather than deep-copied.

## 4. Golden Contracts (`spec/schema/`)

- `spec/schema/rehearsal-receipt.schema.json` — `drycommit/v1` `RehearsalReceipt` contract (including optional `droppedExports` and `shrinkagePercent` metrics).
- `spec/schema/commit-staged-plan.schema.json` — strict `{ planToken, justification }` contract with `additionalProperties: false`.

## 5. Acceptance Matrix

All 5 E2E acceptance cases run against real `@deepseek-ai/cordis@4.2.1` + `@deepseek-ai/dsh-tools@0.3.0-rc.5` in `packages/dsh-plugin/test/e2e-acceptance.test.ts`:

1. Wildcard deletion catching dirty tracked `src/tmp_parser.ts`, narrowing to `./logs`, committing, and blocking replay (`DC_ERR_TOKEN_ALREADY_CONSUMED`).
2. Lazy truncation detection on both `write` and `edit` reporting `droppedExports: ["verifyWebhook", "auditLog"]` and `shrinkagePercent: 80`.
3. Concurrent edit TOCTOU drift abort (`DC_ERR_STATE_DRIFT_CONFLICT`) preserving human edits.
4. Thrashing circuit breaker opening after 3 consecutive `HARD_BLOCKED` attempts (`rm -rf .git`) and short-circuiting the 4th call without calling `bashDriver.rehearse`.
5. Human rejection feedback propagation (`DC_ERR_HUMAN_REJECTED`), forged/cross-session token rejection (`DC_ERR_TOKEN_NOT_FOUND_OR_EXPIRED`), and `CliDryRunDriver` interception of `npm publish`.

## 6. Next Milestones

- **Milestone 2 (JVM Enterprise Core)**: Add `jvm/` with Kotlin 2.x + Java 21 modules (`drycommit-core-kt`, `drycommit-driver-preflight`, `drycommit-driver-jdbc`, `drycommit-driver-k8s`, `drycommit-spring-ai-starter`).
- **Milestone 3 (Cross-Ecosystem)**: Add `packages/mcp-gateway` (`@drycommit/mcp-gateway`) and `packages/console-ui` (React `<BlastRadiusCard />` review panel).
