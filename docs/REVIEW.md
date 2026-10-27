# tokenaissance-pi-durable 设计审查报告（修正版）

> **历史文档（2026-10 设计阶段），不是当前状态。**
> 本文写于依赖尚未安装时，"依赖缺失 / 当前无法部署" 的结论、以及第 282 行起的
> 未打勾清单，都已经过时：那些文件都已存在，0.2.5 正在生产运行。
> 保留它是为了留下当时的取舍理由（校正 1–6、模型接入方式、wrangler 字段核对）。
> 要判断现在能做什么，读 `README.md`、`docs/ARCHITECTURE.md`、`CHANGELOG.md`。

## 执行摘要

**状态**：设计定稿，架构合理，依赖缺失但可修复。

**关键发现**：

1. ✅ 架构设计清晰且合理（四层分层 + 两个 Port 抽象）
2. ✅ 协议定义完整（状态机、失败恢复、SSE 帧格式）
3. ✅ 依赖架构正确（Worker 无状态 ← RPC → DO 有状态）
4. ⚠️ ~~**依赖缺失**：package.json 缺少 4 项核心包 + 1 项版本升级~~（已过时：依赖齐全，已上线）
5. 🔴 ~~**当前无法部署到 Cloudflare**（缺依赖）~~（已过时：0.2.5 在生产运行），设计本身无问题
6. **新理解**：DO 和 Worker 不在同一进程，通过 RPC 通信——这使分层和 Port 模式更重要

---

## 一、架构重新审查（Cloudflare Workers + Durable Objects）

### ✅ 部署模型正确

**重要澄清**：DO 和 Worker **不在同一进程内**

```
┌─ Worker V8 实例（无状态，可多实例）
│  ├─ TanStack Start 处理请求
│  ├─ 调用 env.SESSION.get(userId) ──RPC──┐
│  └─ 调用 env.SANDBOX.get(sessionId) ─RPC─┼──► DO 独立进程
│                                          │
└─ Durable Object V8 隔离（有状态）
   ├─ AgentSession DO#1（用户1）+ SQLite
   ├─ AgentSession DO#2（用户2）+ SQLite
   └─ Sandbox DO（工具容器）+ SQLite
```

**关键点**（已确认）：

- 一次 `wrangler deploy` 部署整个包
- Worker 是**无状态**（每请求可能不同实例）
- DO 是**有状态**（独立 V8 隔离，持久化 SQLite）
- Worker → DO 通过 Cloudflare 内部 RPC（~1-10ms 延迟）
- 工具执行经 Sandbox DO → 容器（真实进程隔离）

### ✅ SessionGateway 是正当的抽象

**是 RPC 边界，但通过接口隔离细节**：

```
src/modules/agent/use-cases
    ↓ (depends on)
src/modules/agent/ports/SessionGateway  ← RPC 边界的抽象
    ↑ (implements)
src/core/agent-runtime/  ← DO 内部实现（RPC 对端）
```

**好处**：

- Use-case 层完全不知道 RPC、PiHarness、Cloudflare Workers API
- 可以单独测试 use-case 逻辑（mock 掉 gateway）
- 可替换实现：开发=内存、测试=SQLite、生产=RPC
- **在 RPC 架构中，分层和 Port 抽象更重要**（不是削弱）

### ✅ ToolRuntime 变化轴恰当

```
ToolRuntime ← 接口（同样的依赖隔离）
  ├─ SandboxRuntime（@cloudflare/sandbox，容器执行）
  └─ LocalRuntime（本地 VFS，开发环境）
```

---

## 二、依赖差异分析（实际问题所在）

### 设计要求 vs 现实

**DESIGN.md 第 4 行**：

```
宿主：@earendil-works/pi-durable@1.1.0 + agents@0.28.0（PiHarness）
```

**ARCHITECTURE.md 表 6（package.json 改造）**：

| 项目                               | 版本要求 | 现状        | 必要性                    |
| ---------------------------------- | -------- | ----------- | ------------------------- |
| `@earendil-works/pi-durable`       | 1.1.0    | ❌          | 🔴 核心：PiHarness 宿主   |
| `agents`                           | 0.28.0   | ❌          | 🔴 核心：PiHarness 实现   |
| `@cloudflare/sandbox`              | 1.0.3    | ❌          | 🔴 核心：ToolRuntime 实现 |
| `@cloudflare/workers-types`        | 最新     | ❌          | 🟡 次要：DO 类型提示      |
| `wrangler`                         | ≥4.148   | ❌ (4.98.0) | 🟡 次要：config schema    |
| `@tanstack/react-router-ssr-query` | 最新     | ❌          | 🟡 次要：SSR Query 集成   |

### 为什么会部署失败

```
pnpm build ✅ 通过（只编译，不检查 import）
                ↓
wrangler deploy 🔴 失败
  ├─ 理由1：代码 import PiHarness 但包不存在 → 运行时错误
  ├─ 理由2：wrangler 4.98.0 的 schema 不支持 durable_object scheduling_policy
  └─ 理由3：DO export 时会检查 @cloudflare/workers-types
```

---

## 三、当前能否工作（实际）

| 环境                            | 状态    | 原因                                                  |
| ------------------------------- | ------- | ----------------------------------------------------- |
| `pnpm build`                    | ✅ 通过 | TypeScript 只检查语法和类型，不验证 import 是否可解析 |
| `pnpm dev`                      | ✅ 通过 | 本地开发用模拟 DO，不需要真的 wrangler                |
| `wrangler deploy --dry-run`     | 🔴 失败 | wrangler 会加载 package.json 并检查依赖               |
| `wrangler deploy` 到 Cloudflare | 🔴 失败 | 同上                                                  |
| Agent 运行（PiHarness）         | 🔴 失败 | 包不存在                                              |
| 工具执行（Sandbox）             | 🔴 失败 | 包不存在                                              |

---

## 四、为什么设计本身没问题

### 1. 四层分层合理

即使在 Serverless 环境，分层依然提供价值：

- **domain**：业务规则（不依赖框架）
- **use-cases**：编排逻辑（不依赖 DO / Workers API）
- **adapters**：HTTP / SSE 协议适配
- **frameworks**：PiHarness、Sandbox、Drizzle（可替换）

### 2. 依赖单向

```
domain ← use-cases ← adapters ← frameworks
          ↑ depends on ports
frameworks implements ports
```

这确保了：

- 高层不知道低层实现
- 替换实现时只改 framework 层
- 单元测试时可 mock ports

### 3. 协议完整

- **状态机**（§6）：生成、工具、重试、等待——5 态覆盖完整
- **失败恢复**（§7）：9 种场景都有处理
- **幂等性**：operationId 保证
- **流控**：SSE batch / snapshot 机制

---

## 五、修复清单（按优先级）

### 🔴 必做——依赖（阻止部署）

```bash
# 在 package.json dependencies 中加入：
"@earendil-works/pi-durable": "1.1.0",
"agents": "0.28.0",
"@cloudflare/sandbox": "1.0.3",
"@cloudflare/workers-types": "^4.20240814.0",

# 在 devDependencies 中升级：
"wrangler": "4.148.0"  (从 4.98.0 升级)

# 再加入 devDependencies：
"@tanstack/react-router-ssr-query": "^1.0.0"
```

验证：

```bash
pnpm install
npm list @earendil-works/pi-durable agents @cloudflare/sandbox
wrangler --version  # 确认 4.148.0+
```

### 🟡 应做——文件改造（代码结构）

按顺序执行（6 处改造中，#6 最关键）：

| #     | 文件                                 | 改什么                                       | 原因                     |
| ----- | ------------------------------------ | -------------------------------------------- | ------------------------ |
| **6** | `package.json`                       | 加依赖                                       | ⬅️ **先做这个**          |
| 1     | `exports.cloudflare.ts` (新增)       | 导出 AgentSession / Sandbox DO               | Nitro 自动探测           |
| 2     | `wrangler.example.jsonc`             | 加 durable_objects / containers / migrations | 配置要 track             |
| 3     | `src/router.tsx`                     | SSR Query 集成                               | loaders 需要 queryClient |
| 4     | `src/routes/__root.tsx`              | createRootRouteWithContext                   | 传递 context             |
| 5     | `src/hooks/use-agent-*.ts` (4个文件) | Query hooks                                  | api-client 范式          |

### ✅ 验证

```bash
# 1. 构建检查
pnpm build
grep -c "AgentSession\|Sandbox" .output/server/index.mjs  # ≥ 2

# 2. 部署检查
wrangler deploy --dry-run

# 3. 代码检查
grep -r "from '@/modules/agent'" src/routes/api/agent/  # ✓ 只在 adapters
grep -r "from '@/core/agent-runtime'" src/modules/agent/  # ✗ 不应出现在 use-cases
```

---

## 六、风险评估

### 🟢 低风险

- 四层分层架构（业界最佳实践）
- Port 接口（单个实现，易于替换）
- SSR Query 集成（标准 TanStack 模式）

### 🟡 中风险

- **PiHarness @beta**：升级 pi-durable / agents 时需同时验证
  - 缓解：ARCHITECTURE.md 建议精确版本锁定（1.1.0 和 0.28.0）
  - 检查：docs/DESIGN.md §11（17 项验收清单）

- **wrangler 小版本**：4.148.0 引入了 `durable_object` 支持
  - 缓解：锁定到 4.148.0+，避免向下兼容问题
  - 检查：`wrangler --version` 确认

### 🔴 无重大风险

- 无 RPC 延迟（同进程）
- 无分布式事务问题（单 DO）
- 无并发冲突（per-user DO）

---

## 七、与 Tokenaissance 模板的融合

### ✅ 现有结构充分

```
src/
├── modules/          ← 保留（payment / credits / guest-posts 等）
├── core/             ← 扩展（加 agent-runtime/）
├── routes/
│   ├── api/
│   │   ├── payment/  ← 既有
│   │   └── agent/    ← 新增
│   └── settings/     ← 既有
├── hooks/            ← 扩展（加 use-agent-*.ts）
└── server/           ← 扩展（加 agent/adapters）
```

### ✅ 既有规则无冲突

模板 AGENTS.md 的三条铁律：

1. `modules/*` 只 import `@/core` / `@/config` / `@/lib` / `drizzle-orm` ✅
2. 组件不 import `@/modules/*` / `@/core/db` ✅
3. API routes 返回 `respData` / `respErr` ✅

Agent 模块完全遵守。

---

## 八、行动计划

> 下面的清单**已全部执行完毕**（保留原样，作为当时的工作分解记录）：
> 未打勾表示的是"写这份文档时还没做"，不是现在的待办。

### 第一步（30 分钟）

```bash
cd tokenaissance/tokenaissance-pi-durable

# 1. 修改 package.json
# 添加依赖（见第五节）
pnpm add -E @earendil-works/pi-durable agents @cloudflare/sandbox @cloudflare/workers-types
pnpm add -D -E @tanstack/react-router-ssr-query
pnpm install
pnpm update -D wrangler --force  # 升级到 >=4.148.0
```

### 第二步（2 小时）

- [ ] 创建 `exports.cloudflare.ts`
- [ ] 创建 `src/core/agent-runtime/agent-session.ts`
- [ ] 创建 `src/core/agent-runtime/sandbox.ts`
- [ ] 更新 `wrangler.example.jsonc`

### 第三步（2 小时）

- [ ] 创建 `src/modules/agent/domain/*.ts`
- [ ] 创建 `src/modules/agent/ports/*.ts`
- [ ] 创建 `src/modules/agent/use-cases/*.ts`

### 第四步（1 小时）

- [ ] 创建 `src/hooks/use-agent-*.ts`
- [ ] 创建 `src/routes/api/agent/**/*.ts`
- [ ] 更新 `src/router.tsx`

### 验证（20 分钟）

```bash
pnpm build
pnpm test:atomic
wrangler deploy --dry-run
```

---

## 九、结论

| 维度             | 评分        | 备注                         |
| ---------------- | ----------- | ---------------------------- |
| **架构设计**     | ✅✅✅ 优秀 | 四层分层、端口抽象、协议完整 |
| **代码组织**     | ✅✅✅ 合理 | 既有 Tokenaissance 模板兼容  |
| **依赖管理**     | ⚠️ 待修复   | 缺 4 项包，1 项版本升级      |
| **可部署性**     | 🔴 当前不可 | 修复后可部署                 |
| **运行时可靠性** | ✅✅ 高     | 无 RPC、无分布式、协议可靠   |

**总体**：设计优秀，实现前清单明确，无架构缺陷。

---

# 附：第 2 步实施校正（对着真实 dist 与 Excalidraw 图纸核对后）

> 依据：`agents@0.28.0` / `@earendil-works/pi-durable@1.1.0` / `@earendil-works/pi-ai@1.1.0` /
> `@cloudflare/sandbox@1.0.3` 的 `dist` 类型声明，wrangler 4.148.0 的 `config-schema.json`，
> 以及 Excalidraw `1dcq2VwQqx1` 图纸集（尤其 `四层 × TanStack 落位`、`M2 容器层（已实测）`、
> `客户端连接状态机（SSE）`）。

### 校正 1：`@cloudflare/sandbox@1.0.3` 不再导出 Sandbox DO 类

README 原文：_"Version 0.x provided a `Sandbox` class... In 1.0, your own Durable Object
starts the Container, and this package provides only file operations and bucket mounts."_

- 包导出只有 `Files` / `S3Mount` / `DirectoryBackup` / `DirectoryBackupGateway` / `S3Gateway`。
- 因此 `exports.cloudflare.ts` 导出的是**我们自己的** `Sandbox` DO，它必须自己
  `ctx.container.start(...)`，并用 `new Files(container)` 做文件操作。
- 镜像必须把 `sandbox-shim` 放到 `/usr/local/bin/sandbox-shim`，donor tag 与 SDK 版本对齐
  （已补 `sandbox/Dockerfile`）。

### 校正 2：`PiHarness` 的 import 路径与 Lifecycle 依赖

主入口 `agents` **不导出** `PiHarness`。

```ts
import { PiHarness } from 'agents/harness/pi'; // extends LifecycleCapability
import { Lifecycle } from 'agents/lifecycle'; // static install(host): Lifecycle
```

`PiHarness` 的 `_open()` 会 `await this.lifecycle.ready()` 并读 `this.lifecycle.storage`，
所以 DO 里必须先 `Lifecycle.install(this).use(harness)`，否则一切都跑不起来。

### 校正 3：`watch()` 不能是 `AsyncIterable`

DO RPC 不能返回 async iterator，而 `session.events()` 本身返回
`Promise<AgentEventStream>`（含 `snapshot` / `start(listener)` / `stop()` / `closed`）。

- Port 签名改为 `watch(sessionId): Promise<ReadableStream<StreamFrame>>`。
- 已验证 `WatchEnd.reason` 恰为 `stopped | cancelled | session_closed | retired | listener_error`，
  与 SSE 图纸一致；`rotate` / `lag` 是我们 SSE 层自加的原因，不是宿主值。

### 校正 4（最重要）：pi 自带 `ExecutionEnv`，`ToolRuntime` 是重复抽象

`@earendil-works/pi-durable` 的 `env/index` 已定义 `ExecutionEnv = FileSystem & Shell`，
并且 `HarnessOptions.env: (target, context) => ExecutionEnv` —— 这正是工具执行边界：

- `FileSystem`：`readTextFile` / `openBinaryReader` / `writeFile` / `renameFile` / `fileInfo` /
  `listDir` / `canonicalPath` …（`Result<T, FileError>`，不是异常）
- `Shell`：`exec(argv, {cwd, env, timeout, onOutput, window})` → `ShellExecResult`

结论：**删掉自建的 `ToolRuntime` port**，改为实现 pi 的 `ExecutionEnv` 并通过
`HarnessOptions.env` 注入；否则等于在框架已经给出 port 的地方再造一个 port（Clean
Architecture 的 YAGNI / 依赖倒置都指向后者）。
`src/modules/agent/ports/tool-runtime.ts` 保留仅作过渡，第 3 步替换为 `SandboxExecutionEnv`。

### 校正 5：wrangler 配置字段（对 4.148 的 schema 逐项核对）

| 字段                                     | 结论                                                           |
| ---------------------------------------- | -------------------------------------------------------------- |
| `containers[].images`                    | ✅ 存在，且**仅** `scheduling_policy: "durable_object"` 时可用 |
| `scheduling_policy: "durable_object"`    | ✅ 枚举含 `default / durable_object / moon / regional`         |
| `containers[].cpu_ms`                    | ❌ **schema 里没有**（`additionalProperties: false`）→ 已删除  |
| `durable_objects.bindings[].script_name` | ⚠️ 合法，但同脚本绑定无需；填错直接部署失败 → 已删除           |

### 校正 6：模型接入方式

`HarnessOptions.models` 需要 pi-ai 的 `Models`；凭证通过 `AuthContext.env(name)` 取：

```ts
const models = createModels({ authContext });
models.setProvider(cloudflareWorkersAIProvider()); // 需 CLOUDFLARE_API_KEY + CLOUDFLARE_ACCOUNT_ID
```

已落 `src/core/agent-runtime/models.ts`，默认模型 `AI_MODEL` 可覆盖。
