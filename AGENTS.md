# Agent Guidelines for DryCommit

## Mandatory Language & Documentation Policy

- **English-Only Engineering Artifacts**: All source code, identifiers, comments, JSDoc, error messages, logs, JSON schemas, tests, git commit messages, and pull request titles/descriptions MUST be written strictly in English.
- **Bilingual README Policy**:
  - `README.md` MUST default to English and include a top language switcher linking to `README.zh-CN.md`.
  - `README.zh-CN.md` MUST provide the complete Simplified Chinese counterpart with a reciprocal top language switcher linking back to `README.md`.
  - Any user-facing change affecting CLI/plugin usage, configuration, or public contracts MUST update both README files together.

## Five Non-Negotiable Design Invariants

1. **Zero Schema Bloat (Single Meta-Tool Reuse)**
   - Do not generate per-tool `*_dry_run` / `*_commit` copies for business tools.
   - Keep original tool schemas untouched, intercept high-risk calls transparently during execution, and register only one global commit meta-tool: `commit_staged_plan(planToken, justification)`.

2. **Cryptographic Binding & Pre-State Fingerprinting (Anti-TOCTOU)**
   - `commit_staged_plan` MUST NOT accept any business arguments—only `planToken` and `justification`.
   - Rehearsal records MUST bind `(sessionId, toolName, canonicalJson(lockedArgs), merkleRoot(preStateFingerprints), expiresAtEpochMs)` with HMAC-SHA256.
   - Before human countersign and before applying committed changes, the engine MUST re-verify pre-state fingerprints and abort with `DC_ERR_STATE_DRIFT_CONFLICT` if concurrent modification occurred.

3. **Observation over Hard-Deny**
   - Phase 1 interception MUST return a normal non-error model-visible tool result (`isError: false`, `executionPhase: "REHEARSAL_ONLY_NOT_COMMITTED"`) containing the `RehearsalReceipt` JSON, rather than a permission-denied hard error.

4. **Zero Long-Held Locks & Copy-on-Write Isolation**
   - Rehearsals MUST run inside isolated CoW/shadow workspaces (or read-only dry-run probes) without mutating the real workspace or holding locks while waiting for LLM reasoning or human approval.
   - Commit for local filesystem mutations MUST apply the deterministic staged artifact captured during rehearsal rather than re-running a potentially non-deterministic shell command.

5. **Thrashing Circuit Breaker**
   - Consecutive `HARD_BLOCKED` rehearsal attempts reaching `maxRehearsalAttempts` (default `3`) in a session MUST open the session circuit (`DC_ERR_THRASHING_CIRCUIT_OPEN`) and short-circuit subsequent high-risk tool calls without spawning sandbox subprocesses.

## Verification Checklist

- Run `pnpm build`, `pnpm typecheck`, and `pnpm test` before committing.
- Verify no CJK characters appear outside `README.zh-CN.md` (and the language-switcher link label in `README.md`).
