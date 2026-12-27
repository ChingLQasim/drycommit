# `@drycommit/dsh-plugin`

Two-Phase Action Rehearsal & Blast-Radius Control Engine plugin bundle for DeepSeek Harness (`@deepseek-ai/dsh >= 0.2.2-rc.1 < 1.0.0-0`).

See the root [README](../../README.md) for architecture details, invariants, configuration options, and development instructions.

## Quick Mount

```bash
pnpm build
dsh plugin --profile web add "file:/absolute/path/to/drycommit/packages/dsh-plugin"
dsh --profile web --dump-config | grep -C 3 drycommit
```
