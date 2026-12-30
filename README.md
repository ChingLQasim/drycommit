**English** | [简体中文](./README.zh-CN.md)

# DryCommit

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)

**Two-Phase Action Rehearsal & Blast-Radius Control Engine for AI Agents.**

![DryCommit Live Rehearsal Demo](./packages/dsh-plugin/assets/drycommit-demo.gif)

*Recorded with [Charmbracelet VHS](https://github.com/charmbracelet/vhs) against the live `@drycommit/core` and `@drycommit/driver-local` engines (`vhs demo/drycommit-demo.tape`).*

DryCommit converts single-blind destructive agent tool calls (`bash`, `write`, `edit`, `str_replace_editor`, SQL DML, HTTP microservice mutations, Kubernetes applies/deletes, and release CLIs) into a safe two-phase protocol:

> **Phase 1: Isolated Rehearsal (`REHEARSAL_ONLY_NOT_COMMITTED`)** → **Agent Self-Correction** → **Phase 2: Cryptographically Bound Commit (`commit_staged_plan`)**

Instead of returning opaque "permission denied" errors or forcing humans to blind-approve raw arguments, DryCommit executes mutations inside isolated Copy-on-Write shadow workspaces, millisecond JDBC savepoints, or read-only dry-run probes, computes exact diffs and blast-radius metrics, and lets the agent observe and narrow unintended collateral damage before anything commits.

---

## Architecture Overview

```mermaid
flowchart LR
    A["Agent calls bash / write / edit / SQL / HTTP / K8s"] --> B{"Risk Classifier"}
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
    J -->|NEEDS_HUMAN_COUNTERSIGN| L["Human Review (userQuestions / ApprovalPanel / Broker)"]
    L -->|Rejected| M["DC_ERR_HUMAN_REJECTED"]
    L -->|Approved| N["Re-verify Fingerprints & Apply Staged Artifact"]
    J -->|SELF_COMMITTABLE| N
```

---

## Five Non-Negotiable Design Invariants

1. **Zero Schema Bloat (Single Meta-Tool Reuse)**
   Original business tool schemas remain untouched (`N` tools become `N + 1`). DryCommit intercepts high-risk calls transparently and registers only one global commit meta-tool: `commit_staged_plan(planToken, justification)`.
2. **Cryptographic Binding & Pre-State Fingerprinting (Anti-TOCTOU)**
   `commit_staged_plan` accepts zero business parameters. Every staged plan is signed with `HMAC_SHA256(secret, sessionId | toolName | canonicalJson(lockedArgs) | merkleRoot(preStateFingerprints) | expiresAtEpochMs)` — byte-identical across TypeScript and Kotlin/Java! Pre-state fingerprints are verified both before human review and immediately before applying changes (`DC_ERR_STATE_DRIFT_CONFLICT` on concurrent edits).
3. **Observation over Hard-Deny**
   Phase 1 intercepts return normal non-error tool results (`isError: false`, `executionPhase: "REHEARSAL_ONLY_NOT_COMMITTED"`) carrying a structured `RehearsalReceipt` JSON payload, enabling the model to self-correct rather than abort.
4. **Zero Long-Held Locks & Copy-on-Write Isolation**
   Rehearsals run inside isolated shadow workspaces (macOS APFS `COPYFILE_FICLONE` + Seatbelt `sandbox-exec` write/network denial, Linux `unshare -Urn`), millisecond JDBC savepoints rolled back immediately, or read-only dry-run probes. Local commits apply deterministic staged artifacts captured during rehearsal rather than re-running potentially non-deterministic shell commands.
5. **Thrashing Circuit Breaker**
   Consecutive `HARD_BLOCKED` attempts reaching `maxRehearsalAttempts` (default: `3`) open the session circuit breaker (`DC_ERR_THRASHING_CIRCUIT_OPEN`), short-circuiting subsequent high-risk calls without spawning sandbox subprocesses.

---

## Milestone 1 Drivers (TypeScript — `@drycommit/driver-local`)

| Driver | Scope | Rehearsal Mechanism | Commit Mechanism |
| :--- | :--- | :--- | :--- |
| **`BashCowDriver`** | Mutating shell commands (`rm`, `mv`, `cp`, `sed -i`, `find -delete`, `>`, `git reset/clean`, etc.) | Isolated APFS CoW / shadow workspace + network & write sandboxing + `git status` cross-check for dirty tracked files | Pre-state SHA-256 verification across all touched targets, then atomic application of captured overlay blobs |
| **`FsGuardDriver`** | `write`, `edit`, `str_replace_editor` | In-memory unified diff, shrinkage check (`> 35%` on `>= 30` lines), comment-aware dropped-export detection, sensitive path & embedded secret scanning | Pre-state SHA-256 verification, then atomic temp-file write + `rename` |
| **`CliDryRunDriver`** | `git push`, `npm/pnpm publish`, `kubectl apply/delete/patch/scale`, `docker rm/rmi/prune`, `terraform apply/destroy` | Read-only probes (`git push --dry-run --porcelain`, `npm pack --dry-run --json`, `kubectl --dry-run=server`, `terraform plan`) | Pre-state check (`git HEAD` / `package.json` SHA-256), then execution of the sealed command |

## Milestone 2 Enterprise JVM Kernel (`jvm/` — Kotlin 2.4 + Java 21)

| Module | Purpose |
| :--- | :--- |
| **`drycommit-core-kt`** | Dependency-free `CanonicalJson`, `PreStateMerkle`, HMAC-bound thread-safe `PlanVault`, `ThrashingCircuitBreaker`, Kotlin `dryCommitPolicy { ... }` DSL, and `DryCommitEngine` (coroutines + blocking Java API). Zero Jackson dependency avoids Jackson 2 vs 3 classpath conflicts. |
| **`drycommit-driver-preflight`** | Declarative read-before-write `PreflightQueryDriver` and built-in `HttpEtagPreflightSpec` using JDK 21 `HttpClient` (`GET` probe + `If-Match` optimistic CAS commit mapping `412`/`409` to `DC_ERR_STATE_DRIFT_CONFLICT`). |
| **`drycommit-driver-jdbc`** | `SqlAstAnalyzer` (JSqlParser 5.4 blocking DDL, multi-statement batches, missing `WHERE`, and tautologies like `1=1`) + `JdbcSavepointDriver` (millisecond savepoint Before/After row images, immediate rollback, lock-free CAS commit). |
| **`drycommit-driver-k8s`** | `KubernetesDryRunDriver` with protected namespace redlines (`kube-system`, etc.), `KubernetesClusterPort`, and Fabric8 `8.0.0` adapter (`dryRun=All` server-side apply & `resourceVersion` CAS checks). |
| **`drycommit-spring-ai-starter`** | `@HighRiskTool` annotation, Spring AI `2.1.1` `DryCommitSpringAiToolkit`, LangChain4j `1.25.0` `DryCommitLangChain4jToolkit`, and Spring Boot `4.2.1` auto-configuration (`DryCommitAutoConfiguration`). |

## Milestone 3 Ecosystem Amplifier (`packages/mcp-gateway` & `packages/console-ui`)

| Package | Purpose |
| :--- | :--- |
| **`@drycommit/mcp-gateway`** | Zero-code stdio/in-memory MCP proxy (`drycommit-mcp-gateway`) that wraps arbitrary upstream MCP servers while preserving original `tools/list` schemas (`N + 1` via `commit_staged_plan`). Supports declarative rules, zero-config read-only bypass, automatic `preflight-tool` read-before-write pairing (`update_*`/`delete_*` → `get_*`, `write_file`/`edit_file` → `read_file`), `dryRun` flag probing, local CoW/FS driver delegation, built-in SQL/shell/secret redlines, thrashing circuit breaking, and an embedded localhost HTTP/SSE countersign server. |
| **`@drycommit/console-ui`** | React 19 component library (`<BlastRadiusCard />`, `<CountersignConsole />`) and standalone Vite web console (`dist-web/`) rendering `drycommit/v1` diffs, severity badges, dirty tracked highlights, dropped exports, reviewer feedback controls, live SSE queue updates, and an offline Receipt Inspector. |

---

## Standard Error Codes (`drycommit/v1`)

- `DC_ERR_TOKEN_NOT_FOUND_OR_EXPIRED` — Unknown, forged, cross-session, or expired token.
- `DC_ERR_TOKEN_ALREADY_CONSUMED` — Single-use token replay or concurrent commit race.
- `DC_ERR_STATE_DRIFT_CONFLICT` — Target file, DB row, ETag, or K8s `resourceVersion` changed between rehearsal and commit.
- `DC_ERR_HUMAN_REJECTED` — Human reviewer declined the staged plan (includes optional reviewer feedback).
- `DC_ERR_THRASHING_CIRCUIT_OPEN` — Session circuit opened after repeated `HARD_BLOCKED` attempts.

---

## Build & Test

### TypeScript / DeepSeek Harness (`Milestone 1`)

- Node.js `>= 22.19.0`, `pnpm`, DeepSeek Harness (`>= 0.2.2-rc.1 < 1.0.0-0`, verified on `0.3.0-rc.5`)

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test

# Install prebuilt bundle from GitHub Releases
dsh plugin --profile web add -w "https://github.com/ChingLQasim/drycommit/releases/download/v0.1.1/drycommit-dsh-plugin-0.1.1.tgz"

# Or mount from a local checkout into a DeepSeek Harness profile
dsh plugin --profile web add "file:/absolute/path/to/drycommit/packages/dsh-plugin"
dsh --profile web --dump-config | grep -C 3 drycommit

# Wrap any stdio MCP server with two-phase rehearsal and live web countersign console
# (pass --console-token or DRYCOMMIT_CONSOLE_TOKEN when binding --console-host to a non-loopback address)
pnpm --filter @drycommit/mcp-gateway exec drycommit-mcp-gateway \
  --console-port 4318 \
  -- node /path/to/upstream-mcp-server.js
```

> **Platform Support (`BashCowDriver`)**: macOS uses APFS `COPYFILE_FICLONE` + `sandbox-exec` write/network isolation. Linux uses bubblewrap (`bwrap`) when installed; without `bwrap`, `BashCowDriver` degrades to blocking out-of-workspace writes, dynamic redirections, and **all** script interpreters, nested shells, and indirect launchers (`node`, `python*`, `awk`, `xargs`, `sh`/`bash`, `eval`/`exec`, etc.—including read-only or workspace-local invocations, because static checks cannot prove an interpreter will not mutate host paths), skipping dependency symlinks, warning that kernel write isolation is absent (the real host filesystem cannot be guaranteed untouched), and forcing `NEEDS_HUMAN_COUNTERSIGN`. Set `requireWriteIsolation: true` to fail closed (`HARD_BLOCKED`) whenever OS write isolation is unavailable. Windows is currently unsupported for `BashCowDriver` shadow execution (hard-blocked explicitly).
>
> **MCP Gateway Console Security & Auth**: `GET /api/health` is intentionally unauthenticated for external liveness probes; all other `/api/*` routes require `Authorization: Bearer <token>` when `--console-token` / `DRYCOMMIT_CONSOLE_TOKEN` is configured. The built-in Console UI prompts for the token on HTTP `401`, supports `#token=<token>` URL fragment handoff (scrubbed from the address bar and stored in `sessionStorage`), and exchanges the Bearer token at `POST /api/events/ticket` for a short-lived single-use SSE ticket (`/api/events?ticket=...`). Legacy `/api/events?token=<token>` query auth remains supported for backward compatibility but exposes the token in HTTP access logs and browser history—prefer `Authorization: Bearer` or `/api/events/ticket`. Loopback detection matches literal `127.0.0.1`, `localhost`, `::1`, and `[::1]` only; equivalent forms such as `127.0.0.2` or `localhost.localdomain` are conservatively treated as non-loopback and require `--console-token` / `DRYCOMMIT_CONSOLE_TOKEN`.

### React Countersign UI (`@drycommit/console-ui`)

```tsx
import '@drycommit/console-ui/styles.css'
import { BlastRadiusCard } from '@drycommit/console-ui'

export function Review({ receipt }: { receipt: RehearsalReceipt }) {
  return (
    <BlastRadiusCard
      receipt={receipt}
      onApprove={(planToken) => approvePlan(planToken)}
      onReject={(planToken, feedback) => rejectPlan(planToken, feedback)}
    />
  )
}
```

### JVM Enterprise Core (`Milestone 2`)

- JDK `>= 21` (compiled to Java 21 bytecode via `options.release = 21` / `jvmTarget = JVM_21`)

```bash
./gradlew check
```

*(Or via root scripts: `pnpm build:jvm` and `pnpm test:jvm`.)*

---

## Plugin Configuration (`cordis.patch.yml`)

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
├── packages/                        # Milestones 1 & 3: TypeScript, DSH, MCP & UI
│   ├── core-ts/                     # @drycommit/core
│   ├── driver-local-ts/             # @drycommit/driver-local
│   ├── dsh-plugin/                  # @drycommit/dsh-plugin
│   ├── mcp-gateway/                 # @drycommit/mcp-gateway
│   └── console-ui/                  # @drycommit/console-ui
└── jvm/                             # Milestone 2: Kotlin 2.4 + Java 21 enterprise kernel
    ├── drycommit-core-kt/
    ├── drycommit-driver-preflight/
    ├── drycommit-driver-jdbc/
    ├── drycommit-driver-k8s/
    └── drycommit-spring-ai-starter/
```

## Roadmap

- **Milestone 1 (Complete)**: TypeScript core engine, local drivers (`BashCowDriver`, `FsGuardDriver`, `CliDryRunDriver`), and `@drycommit/dsh-plugin` (verified on DSH `0.3.0-rc.5`).
- **Milestone 2 (Complete)**: Kotlin 2.4 + Java 21 core library with cross-language cryptographic parity, `PreflightQueryDriver` (HTTP ETag/If-Match), `JdbcSavepointDriver` (JSqlParser + H2 verified), `KubernetesDryRunDriver` (Fabric8), and Spring AI `2.1.1` / LangChain4j `1.25.0` starter.
- **Milestone 3 (Complete)**: `@drycommit/mcp-gateway` zero-code MCP proxy with HTTP/SSE countersign server and `@drycommit/console-ui` React `<BlastRadiusCard />` / `<CountersignConsole />` (28/28 TypeScript unit, DOM, integration, and stdio E2E tests passing).

## License

This project is licensed under the **[MIT + No Capture License (MITNC-1.1)](./LICENSE)** (`SPDX-License-Identifier: LicenseRef-MITNC-1.1`). It is a **source-available** license (not OSI Open Source): MIT-style commercial and non-commercial permissions are granted to everyone except Excluded Parties as defined in Section 2 of [LICENSE](./LICENSE).
