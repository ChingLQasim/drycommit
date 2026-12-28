# `@drycommit/dsh-plugin`

Two-Phase Action Rehearsal & Blast-Radius Control Engine plugin bundle for DeepSeek Harness (`>=0.2.2-rc.1 <0.3.0 || >=0.3.0-rc.1 <0.4.0 || >=0.4.0-rc.1 <1.0.0-0`).

Repository: https://github.com/ChingLQasim/drycommit

![DryCommit Live Rehearsal Demo](./assets/drycommit-demo.gif)

## What It Does

- Intercepts mutating `bash`, `write`, `edit`, and `str_replace_editor` calls and returns non-error `RehearsalReceipt` JSON (`isError: false`, `executionPhase: "REHEARSAL_ONLY_NOT_COMMITTED"`) instead of running mutations blindly.
- **`BashCowDriver`**: Executes mutating shell commands in isolated Copy-on-Write shadow workspaces (network and external-write sandboxed), cross-checks `git status` for uncommitted tracked files, and commits captured overlay blobs atomically.
- **`FsGuardDriver`**: Computes in-memory unified diffs, flags line shrinkage (`> 35%` on `>= 30` lines), detects dropped exports, and scans sensitive paths and embedded secret patterns before atomic temp-file + `rename` writes.
- **`CliDryRunDriver`**: Converts `git push`, `npm/pnpm publish`, `kubectl apply/delete/patch/scale`, `docker rm/rmi/prune`, and `terraform apply/destroy` into read-only dry-run probes.
- Registers a single global commit meta-tool `commit_staged_plan(planToken, justification)` with HMAC-SHA256 parameter binding, pre-state SHA-256 TOCTOU checks (`DC_ERR_STATE_DRIFT_CONFLICT`), `userQuestions` (`plan-review`) / `approval` human countersign, and a 3-strike thrashing circuit breaker (`DC_ERR_THRASHING_CIRCUIT_OPEN`).

## Installation

Install the prebuilt bundle from GitHub Releases:

```bash
dsh plugin --profile web add -w "https://github.com/ChingLQasim/drycommit/releases/download/v0.1.1/drycommit-dsh-plugin-0.1.1.tgz"
```

Or mount from a local checkout during development:

```bash
pnpm build
dsh plugin --profile web add "file:/absolute/path/to/drycommit/packages/dsh-plugin"
dsh --profile web --dump-config | grep -C 3 drycommit
```

## Configuration (`cordis.patch.yml`)

| Key | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `enabled` | `boolean` | `true` | Enable or disable DryCommit interception. |
| `ttlMs` | `number` | `300000` | Lifetime of staged `planToken` entries in milliseconds. |
| `maxRehearsalAttempts` | `number` | `3` | Consecutive `HARD_BLOCKED` attempts before opening the session circuit breaker. |
| `shrinkageThreshold` | `number` | `0.35` | Line-count reduction ratio threshold for `FsGuardDriver` truncation warnings. |
| `minLinesForShrinkage` | `number` | `30` | Minimum original line count before shrinkage checks apply. |
| `commandTimeoutMs` | `number` | `5000` | Timeout in milliseconds for `BashCowDriver` shadow executions. |
| `maxAutoDeleteFiles` | `number` | `20` | Maximum untracked file deletions eligible for `SELF_COMMITTABLE`. |

## License

Licensed under [MIT + No Capture License (MITNC-1.1)](./LICENSE) (`SPDX-License-Identifier: LicenseRef-MITNC-1.1`).
