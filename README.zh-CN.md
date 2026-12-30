[English](./README.md) | **简体中文**

# DryCommit

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)

**面向 AI Agent 的通用高危动作两阶段预演与爆炸半径控制引擎。**

![DryCommit 预演自纠偏实录动画](./packages/dsh-plugin/assets/drycommit-demo.gif)

*使用 [Charmbracelet VHS](https://github.com/charmbracelet/vhs) 直接录制真实 `@drycommit/core` 与 `@drycommit/driver-local` 引擎执行过程（复现命令：`vhs demo/drycommit-demo.tape`）。*

DryCommit 将传统“一阶段单盲开火”的高危工具调用（`bash`、`write`、`edit`、`str_replace_editor`、SQL DML、HTTP 微服务变更、Kubernetes apply/delete 及外部发布 CLI）升级为安全的两阶段协议：

> **Phase 1：隔离沙盘预演（`REHEARSAL_ONLY_NOT_COMMITTED`）** → **Agent 观察爆炸半径自我纠偏** → **Phase 2：加密凭证绑定提交（`commit_staged_plan`）**

不同于返回生硬的“Permission Denied”报错或让人类盲批原始参数，DryCommit 在隔离的写时复制（CoW）影子工作区、毫秒级 JDBC Savepoint 或只读 `--dry-run` 探针中完成预演，输出精确 Diff 与爆炸半径指标，让模型在真正落盘或提交前自行发现并收窄误伤范围。

---

## 架构概览

```mermaid
flowchart LR
    A["Agent 调用 bash / write / edit / SQL / HTTP / K8s"] --> B{"风险分类器"}
    B -->|只读命令| C["放行执行原生工具"]
    B -->|绝对红线 / 熔断已开启| D["HARD_BLOCKED 回执（不签发 Token）"]
    B -->|高危动作| E["Phase 1：隔离沙盘预演"]
    E --> F["PlanVault：HMAC 签名 + 前置 SHA-256 指纹封存"]
    F --> G["返回 RehearsalReceipt（isError: false）"]
    G --> H{"Agent 观察爆炸半径"}
    H -->|存在误伤| A
    H -->|确认符合意图| I["commit_staged_plan(planToken, justification)"]
    I --> J["校验 HMAC + 前置指纹"]
    J -->|发生并发漂移| K["DC_ERR_STATE_DRIFT_CONFLICT"]
    J -->|NEEDS_HUMAN_COUNTERSIGN| L["人工会签（userQuestions / ApprovalPanel / Broker）"]
    L -->|拒绝| M["DC_ERR_HUMAN_REJECTED"]
    L -->|同意| N["二次校验指纹并应用暂存产物"]
    J -->|SELF_COMMITTABLE| N
```

---

## 五条不可破坏的设计铁律

1. **单一元工具复用（Zero Schema Bloat）**
   保持原业务工具 Schema 不变（`N` 个工具仅变为 `N + 1`），在执行层透明拦截高危调用，全局仅注册一个提交元工具：`commit_staged_plan(planToken, justification)`。
2. **参数封存与前置状态指纹防 TOCTOU（Cryptographic Binding）**
   `commit_staged_plan` 不接受任何业务参数。每份暂存计划通过 `HMAC_SHA256(secret, sessionId | toolName | canonicalJson(lockedArgs) | merkleRoot(preStateFingerprints) | expiresAtEpochMs)` 签名绑定——TypeScript 与 Kotlin/Java 两端字节级完全一致。在人工会签前和最终落盘前都会复核前置指纹，发生并发修改立即以 `DC_ERR_STATE_DRIFT_CONFLICT` 中止。
3. **观测态回执而非硬拒绝（Observation over Hard-Deny）**
   Phase 1 拦截返回非错误的工具结果（`isError: false`，`executionPhase: "REHEARSAL_ONLY_NOT_COMMITTED"`），包含完整 `RehearsalReceipt` JSON，引导模型自我修正而非直接放弃任务。
4. **零长锁与写时复制隔离（Zero Long-Held Locks & CoW Isolation）**
   预演在独立影子目录（macOS APFS `COPYFILE_FICLONE` + `sandbox-exec` 断网与禁写隔离，Linux `unshare -Urn`）、毫秒级回滚的 JDBC Savepoint 或只读 `--dry-run` 探针中完成。本地文件提交直接原子应用预演捕获的确定性文件产物，不会二次重跑非确定性的 Shell 命令。
5. **预演死循环熔断器（Thrashing Circuit Breaker）**
   同一会话内连续 `HARD_BLOCKED` 次数达到 `maxRehearsalAttempts`（默认 `3`）即触发熔断（`DC_ERR_THRASHING_CIRCUIT_OPEN`），后续高危调用直接短路拦截，不再启动沙箱子进程。

---

## Milestone 1 本地预演驱动（TypeScript — `@drycommit/driver-local`）

| 驱动 | 拦截范围 | 预演机制 | 提交机制 |
| :--- | :--- | :--- | :--- |
| **`BashCowDriver`** | 本地变更 Shell 命令（`rm`、`mv`、`cp`、`sed -i`、`find -delete`、`>`、`git reset/clean` 等） | 隔离 APFS CoW / 影子工作区 + 网络与文件写入沙箱隔离 + 结合 `git status` 高亮脏追踪文件 | 全量校验涉及目标的 SHA-256 前置指纹后，原子应用预演捕获的 Overlay 文件产物 |
| **`FsGuardDriver`** | `write`、`edit`、`str_replace_editor` | 内存 Unified Diff、行数骤减检测（`>= 30` 行且缩水 `> 35%`）、剥离注释后的导出符号丢失检测、敏感路径与硬编码密钥扫描 | 校验原文件 SHA-256 指纹未漂移后，通过临时文件写入 + `rename` 原子落盘 |
| **`CliDryRunDriver`** | `git push`、`npm/pnpm publish`、`kubectl apply/delete/patch/scale`、`docker rm/rmi/prune`、`terraform apply/destroy` | 只读预演探针（`git push --dry-run --porcelain`、`npm pack --dry-run --json`、`kubectl --dry-run=server`、`terraform plan`） | 校验前置状态指纹（`git HEAD` / `package.json` SHA-256）后执行封存的原命令 |

## Milestone 2 企业级 JVM 内核（`jvm/` — Kotlin 2.4 + Java 21）

| 模块 | 核心能力 |
| :--- | :--- |
| **`drycommit-core-kt`** | 零 Jackson 依赖的 `CanonicalJson`、`PreStateMerkle`、HMAC 绑定且线程安全的 `PlanVault`、`ThrashingCircuitBreaker`、Kotlin `dryCommitPolicy { ... }` DSL 及支持协程与阻塞 Java API 的 `DryCommitEngine`（规避 Jackson 2/3 类路径冲突）。 |
| **`drycommit-driver-preflight`** | 声明式“先读后写” `PreflightQueryDriver` 与基于 JDK 21 `HttpClient` 的 `HttpEtagPreflightSpec`（只读 `GET` 探测 + `If-Match` CAS 提交，自动将 `412`/`409` 映射为 `DC_ERR_STATE_DRIFT_CONFLICT`）。 |
| **`drycommit-driver-jdbc`** | `SqlAstAnalyzer`（JSqlParser 5.4 阻断 DDL、多语句批处理、无 `WHERE` 及 `1=1` 等永真条件）+ `JdbcSavepointDriver`（毫秒级 Savepoint 前后镜像、立即回滚释放锁、CAS 指纹提交）。 |
| **`drycommit-driver-k8s`** | `KubernetesDryRunDriver`（保护 `kube-system` 等命名空间红线）、`KubernetesClusterPort` 与 Fabric8 `8.0.0` 适配器（服务端 `dryRun=All` 校验与 `resourceVersion` CAS 检查）。 |
| **`drycommit-spring-ai-starter`** | `@HighRiskTool` 注解、Spring AI `2.1.1` `DryCommitSpringAiToolkit`、LangChain4j `1.25.0` `DryCommitLangChain4jToolkit` 与 Spring Boot `4.2.1` 自动装配（`DryCommitAutoConfiguration`）。 |

## Milestone 3 跨生态放大器（`packages/mcp-gateway` 与 `packages/console-ui`）

| 模块 | 核心能力 |
| :--- | :--- |
| **`@drycommit/mcp-gateway`** | 零代码 stdio/内存 MCP 代理（`drycommit-mcp-gateway`），在保持上游 `tools/list` Schema 不变的前提下仅追加 `commit_staged_plan`（`N + 1`）。支持声明式策略规则、只读工具零配置放行、`preflight-tool` 先读后写自动配对（`update_*`/`delete_*` → `get_*`、`write_file`/`edit_file` → `read_file`）、`dryRun` 参数探测、本地 CoW/FS 驱动委托、内置 SQL/Shell/密钥红线、熔断器及内置 localhost HTTP/SSE 会签控制台。 |
| **`@drycommit/console-ui`** | React 19 组件库（`<BlastRadiusCard />`、`<CountersignConsole />`）与独立 Vite Web 控制台（`dist-web/`），可视化展示 `drycommit/v1` Diff、严重级别、脏追踪文件高亮、丢失导出符号、审批与拒绝反馈操作、实时 SSE 队列更新及离线 Receipt Inspector。 |

---

## 标准错误码（`drycommit/v1`）

- `DC_ERR_TOKEN_NOT_FOUND_OR_EXPIRED` — 票据不存在、被伪造、跨会话或超过 TTL。
- `DC_ERR_TOKEN_ALREADY_CONSUMED` — 一次性票据重放或并发提交竞争。
- `DC_ERR_STATE_DRIFT_CONFLICT` — 文件、数据库行、HTTP `ETag` 或 K8s `resourceVersion` 在预演与提交之间发生并发漂移。
- `DC_ERR_HUMAN_REJECTED` — 人工会签打回（携带 reviewer 填写的反馈意见）。
- `DC_ERR_THRASHING_CIRCUIT_OPEN` — 连续触发 `HARD_BLOCKED` 达到阈值后会话熔断。

---

## 构建与测试

### TypeScript / DeepSeek Harness（`Milestone 1`）

- Node.js `>= 22.19.0`、`pnpm`、DeepSeek Harness（`>= 0.2.2-rc.1 < 1.0.0-0`，已在 `0.3.0-rc.5` 上验证）

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test

# 从 GitHub Release 一键安装预构建包
dsh plugin --profile web add -w "https://github.com/ChingLQasim/drycommit/releases/download/v0.1.1/drycommit-dsh-plugin-0.1.1.tgz"

# 或从本地源码挂载到 DeepSeek Harness Profile
dsh plugin --profile web add "file:/absolute/path/to/drycommit/packages/dsh-plugin"
dsh --profile web --dump-config | grep -C 3 drycommit

# 零代码包装任意 stdio MCP Server 并启动本地 HTTP/SSE 会签控制台
# （绑定非回环地址时必须通过 --console-token 或 DRYCOMMIT_CONSOLE_TOKEN 配置鉴权令牌）
pnpm --filter @drycommit/mcp-gateway exec drycommit-mcp-gateway \
  --console-port 4318 \
  -- node /path/to/upstream-mcp-server.js
```

> **平台支持说明（`BashCowDriver`）**：macOS 使用 APFS `COPYFILE_FICLONE` + `sandbox-exec` 写与网络隔离。Linux 优先使用 bubblewrap（`bwrap`）实现完整只读根与网络隔离；未安装 `bwrap` 时自动降级（阻断越界写入、动态重定向，并一律阻断**所有**脚本解释器、嵌套 shell 与间接启动器——如 `node`、`python*`、`awk`、`xargs`、`sh`/`bash`、`eval`/`exec` 等，**含只读与工作区内调用**，因静态检查无法证明解释器不会修改宿主路径），跳过依赖目录符号链接，显式警告缺少内核写隔离且无法保证真实宿主文件系统未被修改，并强制要求 `NEEDS_HUMAN_COUNTERSIGN`。可通过 `requireWriteIsolation: true` 在缺少 OS 写隔离时直接 fail-closed 返回 `HARD_BLOCKED`。Windows 暂不支持 `BashCowDriver` 影子执行（显式返回 `HARD_BLOCKED`）。
>
> **MCP 网关控制台安全与鉴权**：`GET /api/health` 刻意保持免鉴权以供外部存活探针调用；当配置了 `--console-token` / `DRYCOMMIT_CONSOLE_TOKEN` 时，其余所有 `/api/*` 路由均强制要求 `Authorization: Bearer <token>`。内置 Console UI 在收到 HTTP `401` 时会弹出令牌输入框，支持 `#token=<token>` URL 片段传入（立即从地址栏擦除并写入 `sessionStorage`），并通过 `POST /api/events/ticket` 用 Bearer 令牌换取短时一次性 SSE 票据（`/api/events?ticket=...`）。兼容保留的 `/api/events?token=<token>` 查询参数可能进入 HTTP 访问日志与浏览器历史，请优先使用 `Authorization: Bearer` 或 `/api/events/ticket`。回环地址判定仅匹配字面量 `127.0.0.1`、`localhost`、`::1` 与 `[::1]`；`127.0.0.2` 或 `localhost.localdomain` 等价回环形式会被保守视为非回环并强制要求 `--console-token` / `DRYCOMMIT_CONSOLE_TOKEN`。

### React 会签审查组件（`@drycommit/console-ui`）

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

### JVM 企业级内核（`Milestone 2`）

- JDK `>= 21`（通过 `options.release = 21` / `jvmTarget = JVM_21` 产出于 Java 21 字节码）

```bash
./gradlew check
```

（或通过根目录脚本：`pnpm build:jvm`、`pnpm test:jvm`。）

---

## 插件配置（`cordis.patch.yml`）

| 配置项 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `enabled` | `boolean` | `true` | 是否启用 DryCommit 拦截。 |
| `ttlMs` | `number` | `300000` | `planToken` 有效时间（毫秒）。 |
| `maxRehearsalAttempts` | `number` | `3` | 连续 `HARD_BLOCKED` 触发熔断的阈值。 |
| `shrinkageThreshold` | `number` | `0.35` | `FsGuardDriver` 文件行数骤减告警比例阈值。 |
| `minLinesForShrinkage` | `number` | `30` | 触发缩水检测的最小原文件行数。 |
| `commandTimeoutMs` | `number` | `5000` | `BashCowDriver` 影子执行超时时间（毫秒）。 |
| `maxAutoDeleteFiles` | `number` | `20` | 允许自动放行（`SELF_COMMITTABLE`）的最大未追踪文件删除数量。 |

---

## 仓库目录结构

```text
drycommit/
├── AGENTS.md                        # 语言铁律与五条架构铁律
├── HANDOFF.md                       # 英文架构与工程交接文档
├── spec/schema/                     # 跨语言 drycommit/v1 JSON Schema 契约
├── packages/                        # Milestones 1 & 3：TypeScript、DSH、MCP 与 UI
│   ├── core-ts/                     # @drycommit/core
│   ├── driver-local-ts/             # @drycommit/driver-local
│   ├── dsh-plugin/                  # @drycommit/dsh-plugin
│   ├── mcp-gateway/                 # @drycommit/mcp-gateway
│   └── console-ui/                  # @drycommit/console-ui
└── jvm/                             # Milestone 2：Kotlin 2.4 + Java 21 企业级内核
    ├── drycommit-core-kt/
    ├── drycommit-driver-preflight/
    ├── drycommit-driver-jdbc/
    ├── drycommit-driver-k8s/
    └── drycommit-spring-ai-starter/
```

## 演进路线

- **Milestone 1（已完成）**：TypeScript 核心引擎、三大本地预演驱动与 `@drycommit/dsh-plugin` 插件（已在 DSH `0.3.0-rc.5` 上验证）。
- **Milestone 2（已完成）**：Kotlin 2.4 + Java 21 核心内核（跨语言密码学字节级对齐）、`PreflightQueryDriver`（HTTP ETag/If-Match）、`JdbcSavepointDriver`（JSqlParser + H2 实测）、`KubernetesDryRunDriver`（Fabric8）与 Spring AI `2.1.1` / LangChain4j `1.25.0` Starter。
- **Milestone 3（已完成）**：`@drycommit/mcp-gateway` 零代码 MCP 代理网关（内置 HTTP/SSE 会签服务）与 `@drycommit/console-ui` React `<BlastRadiusCard />` / `<CountersignConsole />`（全部 28 项 TypeScript 单测、DOM、集成与真实 stdio 管道端到端测试通过）。

## 许可证

本项目采用 **[MIT + No Capture License (MITNC-1.1)](./LICENSE)**（`SPDX-License-Identifier: LicenseRef-MITNC-1.1`）。该许可证属于 **source-available（源码可用）** 许可证（非 OSI 开源许可证）：对除 [LICENSE](./LICENSE) 第 2 节所定义的排除方（Excluded Parties）以外的所有人授予类似 MIT 的自由使用、修改与商业分发权限。
