**English** | [简体中文](./README.zh-CN.md)

# DryCommit

**Two-Phase Action Rehearsal & Blast-Radius Control Engine for AI Agents.**

DryCommit converts single-blind destructive agent tool calls (`bash`, `write`, `edit`, `str_replace_editor`, and external release CLIs) into a safe two-phase protocol:

> **Phase 1: Isolated Rehearsal (`REHEARSAL_ONLY_NOT_COMMITTED`)** → **Agent Self-Correction** → **Phase 2: Cryptographically Bound Commit (`commit_staged_plan`)**

Instead of returning opaque "permission denied" errors or forcing humans to blind-approve raw shell arguments, DryCommit executes local mutations inside an isolated Copy-on-Write shadow workspace, computes exact diffs and blast-radius metrics, and lets the agent observe and narrow unintended collateral damage before anything touches your real workspace.

---

## Architecture Overview

```mermaid
flowchart LR
    A["Agent calls bash / write / edit"] --> B{"Risk Classifier"}
    B -->|Read-only| C["Execute Native Tool"]
    B -->|Redline / Circuit Open| D["HARD_BLOCKED Receipt (No Token)"]
    B -->|High-Risk| E["Phase 1: Isolated Rehearsal"]
    E --> F["PlanVault: Seal HMAC + Pre-State SHA-256"]
    F --> G["Return RehearsalReceipt (isError: false)"]
    G --> H{"Agent Observes Blast Radius"}
    H -->|Unintended impact| A
    H -->|Intent matches| I["commit_staged_plan(planToken, justification)"]
    I --> J["Verify HMAC + Pre-State Fingerprints"]
    J -->|Drift detected| K["DC_ERR_STATE_DRIFT_CONFLICT"]
    J -->|NEEDS_HUMAN_COUNTERSIGN| L["Human Review (userQuestions / ApprovalPanel)"]
    L -->|Rejected| M["DC_ERR_HUMAN_REJECTED"]
    L -->|Approved| N["Re-verify Fingerprints & Apply Staged Artifact"]
    J -->|SELF_COMMITTABLE| N
```

---

## Five Non-Negotiable Design Invariants

1. **Zero Schema Bloat (Single Meta-Tool Reuse)**
   Original business tool schemas remain untouched. DryCommit intercepts high-risk calls transparently and registers only one global commit meta-tool: `commit_staged_plan(planToken, justification)`.
2. **Cryptographic Binding & Pre-State Fingerprinting (Anti-TOCTOU)**
   `commit_staged_plan` accepts zero business parameters. Every staged plan is signed with `HMAC_SHA256(secret, sessionId | toolName | canonicalJson(lockedArgs) | merkleRoot(preStateFingerprints) | expiresAtEpochMs)`. Pre-state fingerprints are verified both before human review and immediately before applying changes (`DC_ERR_STATE_DRIFT_CONFLICT` on concurrent edits).
3. **Observation over Hard-Deny**
   Phase 1 intercepts return normal non-error tool results (`isError: false`, `executionPhase: "REHEARSAL_ONLY_NOT_COMMITTED"`) carrying a structured `RehearsalReceipt` JSON payload, enabling the model to self-correct rather than abort.
4. **Zero Long-Held Locks & Copy-on-Write Isolation**
   Rehearsals run inside isolated shadow workspaces (macOS APFS `COPYFILE_FICLONE` + Seatbelt `sandbox-exec` write/network denial, Linux `unshare -Urn`) or read-only dry-run probes. Local commits apply the exact deterministic staged artifacts captured during rehearsal instead of re-running potentially non-deterministic shell commands.
5. **Thrashing Circuit Breaker**
   Consecutive `HARD_BLOCKED` attempts reaching `maxRehearsalAttempts` (default: `3`) open the session circuit breaker (`DC_ERR_THRASHING_CIRCUIT_OPEN`), short-circuiting subsequent high-risk calls without spawning sandbox subprocesses.

---

## Milestone 1 Drivers (`@drycommit/driver-local`)

| Driver | Scope | Rehearsal Mechanism | Commit Mechanism |
| :--- | :--- | :--- | :--- |
| **`BashCowDriver`** | Mutating shell commands (`rm`, `mv`, `cp`, `sed -i`, `find -delete`, `>`, `git reset/clean`, etc.) | Isolated APFS CoW / shadow workspace + network & write sandboxing + `git status` cross-check for dirty tracked files | Pre-state SHA-256 verification across all touched targets, then atomic application of captured overlay blobs |
| **`FsGuardDriver`** | `write`, `edit`, `str_replace_editor` | In-memory unified diff, shrinkage check (`> 35%` on `>= 30` lines), comment-aware dropped-export detection, sensitive path & embedded secret scanning | Pre-state SHA-256 verification, then atomic temp-file write + `rename` |
| **`CliDryRunDriver`** | `git push`, `npm/pnpm publish`, `kubectl apply/delete/patch/scale`, `docker rm/rmi/prune`, `terraform apply/destroy` | Read-only probes (`git push --dry-run --porcelain`, `npm pack --dry-run --json`, `kubectl --dry-run=server`, `terraform plan`) | Pre-state check (`git HEAD` / `package.json` SHA-256), then execution of the sealed command |

---

## Example `RehearsalReceipt` (`drycommit/v1`)

```json
{
  "protocol": "drycommit/v1",
  "executionPhase": "REHEARSAL_ONLY_NOT_COMMITTED",
  "toolName": "bash",
  "planToken": "pln_m9x8k2_a1b2c3d4e5f60708_9f8a2c11",
  "expiresAtEpochMs": 1798344300000,
  "policyVerdict": "NEEDS_HUMAN_COUNTERSIGN",
  "blastRadius": {
    "severity": "HIGH",
    "summary": "Shell command exited 0 in shadow workspace; deletes 6 file(s) (1 git-tracked dirty file(s)!).",
    "metrics": {
      "filesCreated": 0,
      "filesModified": 0,
      "filesDeleted": 6,
      "trackedDirtyFilesTouched": 1,
      "linesAdded": 0,
      "linesRemoved": 6
    },
    "warnings": [
      "CRITICAL: Deletes uncommitted changes in tracked source file 'src/tmp_parser.ts'."
    ]
  },
  "diffs": [
    {
      "target": "src/tmp_parser.ts",
      "changeType": "DELETE",
      "preStateFingerprint": "sha256:4b227777...",
      "preview": "@@ -1,1 +0,0 @@ (1 lines deleted) (working tree had uncommitted modifications)"
    }
  ],
  "agentGuidance": "Action NOT committed yet. Review warnings carefully: if unintended files or entities were matched, call the original tool again with narrower arguments. If the blast radius matches user intent, call commit_staged_plan(planToken, justification)."
}
```

### Standard Error Codes

- `DC_ERR_TOKEN_NOT_FOUND_OR_EXPIRED` — Unknown, forged, cross-session, or expired token.
- `DC_ERR_TOKEN_ALREADY_CONSUMED` — Single-use token replay or concurrent commit race.
- `DC_ERR_STATE_DRIFT_CONFLICT` — Target file or pre-state changed between rehearsal and commit (TOCTOU protection).
- `DC_ERR_HUMAN_REJECTED` — Human reviewer declined the staged plan (includes optional reviewer feedback).
- `DC_ERR_THRASHING_CIRCUIT_OPEN` — Session circuit opened after repeated `HARD_BLOCKED` attempts.

---

## Installation & Development

### Requirements

- Node.js `>= 22.19.0`
- `pnpm` (via `corepack enable pnpm`)
- DeepSeek Harness (`@deepseek-ai/dsh` `>= 0.2.2-rc.1 < 1.0.0-0`, verified on `0.3.0-rc.5`)

### Build & Test

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

### Mount into a DeepSeek Harness Profile

```bash
pnpm build
dsh plugin --profile web add "file:/absolute/path/to/drycommit/packages/dsh-plugin"
dsh --profile web --dump-config | grep -C 3 drycommit
```

### Plugin Configuration (`cordis.patch.yml`)

| Key | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `enabled` | `boolean` | `true` | Enable or disable DryCommit interception. |
| `ttlMs` | `number` | `300000` | Lifetime of staged `planToken` entries in milliseconds. |
| `maxRehearsalAttempts` | `number` | `3` | Consecutive `HARD_BLOCKED` attempts before opening the session circuit breaker. |
| `shrinkageThreshold` | `number` | `0.35` | Line-count reduction ratio threshold for `FsGuardDriver` truncation warnings. |
| `minLinesForShrinkage` | `number` | `30` | Minimum original line count before shrinkage checks apply. |
| `commandTimeoutMs` | `number` | `5000` | Timeout in milliseconds for `BashCowDriver` shadow executions. |
| `maxAutoDeleteFiles` | `number` | `20` | Maximum untracked file deletions eligible for `SELF_COMMITTABLE`. |

---

## Repository Layout

```text
drycommit/
├── AGENTS.md                        # Language rules & 5 design invariants
├── HANDOFF.md                       # Architecture & engineering handoff spec
├── spec/schema/                     # Cross-language drycommit/v1 JSON schemas
└── packages/
    ├── core-ts/                     # @drycommit/core: PlanVault, HMAC, diff, symbols, circuit breaker
    ├── driver-local-ts/             # @drycommit/driver-local: BashCow, FsGuard, CliDryRun drivers
    └── dsh-plugin/                  # @drycommit/dsh-plugin: Cordis bundle for DeepSeek Harness
```

## Roadmap

- **Milestone 1 (Complete)**: TypeScript core engine, local drivers (`BashCowDriver`, `FsGuardDriver`, `CliDryRunDriver`), `@drycommit/dsh-plugin`, and 19/19 unit & DSH E2E acceptance tests.
- **Milestone 2 (Planned)**: Kotlin 2.x + Java 21 core library (`PreflightQueryDriver`, `JdbcSavepointDriver`, Spring AI / LangChain4j starter).
- **Milestone 3 (Planned)**: `@drycommit/mcp-gateway` zero-code proxy for arbitrary MCP servers and a React blast-radius review UI.

## License

[MIT](./LICENSE)
