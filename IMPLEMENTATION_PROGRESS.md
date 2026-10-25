# 实施进度报告

**总体目标**：把 tokenaissance-pi-durable 从"模板 + 设计稿"落到可部署的 pi-durable 宿主
**约束**：遵守 clean-architecture + TanStack（query/router/start/integration）四项 skill；所有宿主 API 以真实 `dist` 声明为准，不照抄设计稿。

---

## ✅ 第 1 步：依赖（已完成，字段已按真实包校正）

`package.json` 新增：

| 包                                 | 版本               | 为什么                                                                                   |
| ---------------------------------- | ------------------ | ---------------------------------------------------------------------------------------- |
| `@earendil-works/pi-durable`       | `1.1.0`            | `Harness` / entries / tasks / documents / `ExecutionEnv`                                 |
| `agents`                           | `0.28.0`           | `PiHarness`（`agents/harness/pi`）+ `Lifecycle`（`agents/lifecycle`）                    |
| `@earendil-works/pi-ai`            | `1.1.0`            | `createModels` / `cloudflareWorkersAIProvider`，直接 import 故需显式声明                 |
| `@cloudflare/sandbox`              | `1.0.3`            | `Files` / `DirectoryBackup`（**不含 DO 类**）                                            |
| `@cloudflare/workers-types`        | `^4.20240814.0`    | DO / `cloudflare:workers` 类型（放在 devDependencies）                                   |
| `wrangler`                         | `4.98.0 → 4.148.0` | `containers[].images` 与 `scheduling_policy: durable_object` 自 4.148 起才被 schema 接受 |
| `@tanstack/react-router-ssr-query` | `^1.0.2`           | `setupRouterSsrQueryIntegration`（第 4 步用）                                            |

> 结论：三个宿主包的 pin 版本都真实存在于 registry；`agents@0.28.0` 的 peer 里 15 个是 optional，
> 必需的是 `zod` / `@modelcontextprotocol/{sdk,client,server}`，与模板现有 2.3.1 存在版本差（见"阻塞"）。

---

## ✅ 第 2 步：DO 导出 + 配置（代码完成，待编译验证）

| 文件                                         | 状态       | 要点                                                                                                                                                                                                 |
| -------------------------------------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `exports.cloudflare.ts`                      | ✅         | 具名导出 `AgentSession` / `Sandbox`；Nitro `cloudflare_module` 自动探测                                                                                                                              |
| `wrangler.example.jsonc`                     | ✅（已修） | 删掉 schema 里不存在的 `cpu_ms`；删掉同脚本多余的 `script_name`；保留 `images` + `durable_object`                                                                                                    |
| `sandbox/Dockerfile`                         | ✅（新）   | 从 `cloudflare/sandbox:1.0.3` 拷 `sandbox-shim` 到 `/usr/local/bin`，donor tag 与 SDK 对齐                                                                                                           |
| `src/core/agent-runtime/env.ts`              | ✅（新）   | `Env` = `SESSION` / `SANDBOX` 两个 DO 命名空间 + CF 凭证 + 可选 `BACKUPS`                                                                                                                            |
| `src/core/agent-runtime/models.ts`           | ✅（新）   | `createModels({authContext})` + `cloudflareWorkersAIProvider()`；`AI_MODEL` 可覆盖                                                                                                                   |
| `src/core/agent-runtime/agent-session.ts`    | ✅（重写） | `Lifecycle.install(this).use(new PiHarness({harness: ({storage, context}) => Harness.open(storage, {models, registry}, context), defaults: {model}}))`；`watch()` 返回 `ReadableStream<StreamFrame>` |
| `src/core/agent-runtime/sandbox.ts`          | ✅（重写） | 自有 DO 启动容器（`instance: "lite"`、`enableInternet: false`、inactivity 10min）；`Files` 做文件；自建 `AbortController` 做超时；`/workspace/<sid>` 路径守卫                                        |
| `src/modules/agent/domain/session.ts`        | ✅（改）   | `end.reason` 补宿主 `WatchEnd` 五值 + 我方 `rotate`/`lag`/`timeout`                                                                                                                                  |
| `src/modules/agent/ports/session-gateway.ts` | ✅（改）   | `watch(sessionId): Promise<ReadableStream<StreamFrame>>`（RPC 不能返回 async iterator）                                                                                                              |

### 本轮从源码/图纸核对出的 6 处校正

1. `@cloudflare/sandbox@1.0.3` **不再导出** `Sandbox` DO 类 → 容器由我们自己的 DO 启动。
2. `PiHarness` 在 `agents/harness/pi`，`Lifecycle` 在 `agents/lifecycle`；`PiHarness` 内部
   `await this.lifecycle.ready()`，**不装 Lifecycle 就跑不起来**。
3. `watch()` 跨 DO RPC → 必须是 `ReadableStream`，不能是 `AsyncIterable`。
4. pi-durable 自带 `ExecutionEnv`（`FileSystem & Shell`）+ `HarnessOptions.env` →
   自建 `ToolRuntime` 是重复抽象（第 3 步替换为 `SandboxExecutionEnv`）。
5. wrangler：`cpu_ms` 不存在于 `ContainerApp`（`additionalProperties: false`）；`script_name` 同脚本无需。
6. 模型走 `cloudflare-workers-ai` provider，凭证经 `AuthContext.env()` 读
   `CLOUDFLARE_API_KEY` / `CLOUDFLARE_ACCOUNT_ID`。

---

## ✅ 验证结果（第 2 步已实测，不是"应该能跑"）

| 检查     | 命令                                                              | 结果                                                                                    |
| -------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| 类型检查 | `npx tsc --noEmit`                                                | **0 error**                                                                             |
| 生产构建 | `pnpm build`                                                      | ✅ built in 2.66s                                                                       |
| CF 构建  | `pnpm cf:build`（`NITRO_PRESET=cloudflare_module`）               | ✅ 通过                                                                                 |
| DO 导出  | `grep -c AgentSession .output/server/index.mjs`                   | 3（`export { AgentSession, Sandbox, cloudflare_module_default as default }`）           |
| 配置合并 | `.output/server/wrangler.json`                                    | `durable_objects` / `containers` / `migrations` 均在                                    |
| 部署预检 | `wrangler deploy --dry-run --config .output/server/wrangler.json` | 走到 **Docker build** 才失败（`~/.docker/buildx` 被沙箱拒绝写），配置与 schema 全部通过 |

### 安装问题（已解决，记录以防复发）

`pnpm install` 曾在 `resolved 77` 停 30 分钟。**根因是残留 pnpm 进程占着 store 锁**（前一次被 `job_kill` 的
wrapper 被杀、子进程仍在）。`pgrep -fl pnpm` 找到并用 `kill` 清掉后，同一份 `package.json` 4–9 秒装完。
单包隔离测试（pi-durable 9.8s / agents 7.2s / sandbox 4.7s）证明 registry 与包本身都没问题。

### 两个部署前提（写进 UPGRADING 之前先记在这）

1. **`wrangler.jsonc` 必须本地存在**。它被 gitignore；缺失时 `cf:build` 产出的 wrangler.json
   **不含** `durable_objects` / `containers` / `migrations`，DO 永远不会被绑定。已从模板复制一份。
2. **容器 image 路径要相对 `.output/server/`**。Nitro 把配置整份拷进 `.output/server/wrangler.json`，
   所以 `dockerfile` 写 `../../sandbox/Dockerfile`（不是 `./sandbox/Dockerfile`），否则 dry-run 报
   `Missing file or directory: .output/server/sandbox/Dockerfile`。

### 依赖版本现实（peer 警告，不阻塞）

- `wrangler@4.148.0` 要求 `@cloudflare/workers-types@^5` → 已升到 `^5.20261006.1`。
  但 **不要**把 workers-types 放进 `tsconfig.types`：它会重定义 `fetch`/`Response`，把 DOM 侧的
  `Response.json()` 变成 `unknown`，模板里 20+ 处现有代码立刻报错。改为 `src/core/agent-runtime/cloudflare.d.ts`
  只声明 DO 真正用到的成员（`Container` / `ExecProcess` / `DurableObjectNamespace` / `R2Bucket`）。
- `agents@0.28.0` 的三个必需 peer 与模板现有版本不一致（`@modelcontextprotocol/sdk 1.30.0` 需 1.29.0→1.30.0、
  `client`/`server` 需 2.0.0 而模板是 2.3.1）。当前只是警告；若后续要用 agents 的 MCP 能力，需要对齐。
- 既有问题（非本次引入）：`better-auth@1.7.7` 要 `drizzle-orm ^0.45.2`，模板是 `0.44.7`。

## ✅ 第 3 步：工具执行 = pi 的 ExecutionEnv（范围比原计划小一半）

原计划要写 `ToolRuntime` port + 4 个 `defineTool`。核对源码后改成用 pi 自带的抽象，
**净少写约 300 行，同时把 replay 语义交回宿主**。

| 文件                                      | 内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/core/agent-runtime/sandbox-env.ts`   | `ContainerExecutionEnv implements ExecutionEnv`：`id` / `cwd` / `absolutePath` / `joinPath` / `readTextFile` / `readBinaryFile` / `readTextLines` / `openTextLineReader` / `openBinaryReader` / `writeFile` / `appendFile` / `truncateFile` / `flushFile` / `renameFile` / `remove` / `createDir` / `fileInfo` / `listDir` / `exists` / `canonicalPath` / `exec` / `cleanup`；`watch` / `openDirReader` / `createTempDir` / `createTempFile` 返回 `not_supported`（容器上没有这些能力，不假装有） |
| `src/core/agent-runtime/agent-session.ts` | `registry.install(CodingTools)`（pi 的 read/write/edit/bash，replay 由 pi 定）；`env: (target) => new ContainerExecutionEnv(env.SANDBOX.getByName(userId), target.conversationId, ...)`；`userId` 取自 `this.ctx.id.name`（DO id 即用户，不落库）                                                                                                                                                                                                                                                 |
| `src/modules/agent/ports/tool-runtime.ts` | **已删除**。`ports/index.ts` 用注释说明为什么这里故意没有工具 port                                                                                                                                                                                                                                                                                                                                                                                                                                |

**验证**：`npx tsc --noEmit` 0 error；`pnpm cf:build` 通过；bundle 仍为
`export { AgentSession, Sandbox, cloudflare_module_default as default }`。

**已知边界（写进代码注释，不是 TODO）**：

- `Files` 无 Range → 位置读是"整文件读 + 切片"，大文件读会多传一次。
- `fileInfo.mtimeMs` / `listDir.size` 返回 0：容器 `stat` 只给了 type + size，没有 mtime。
- `exec` 超时由自建 `AbortController` + `kill()` 兜底（平台没有 timeout 选项）。

---

## 🖼 图纸已按实际情况更新（Excalidraw，workspace 9Zq6XgRe98z）

| 图纸                              | scene         | 改了什么                                                                                                                                                                                           |
| --------------------------------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M2 容器层（已实测）               | `AeaaxTJiI58` | 追加"校正（实施核对）"块：sandbox 1.0 不导出 DO 类；Files 实名（无 `listDir`，是 `readDirectory`）；读无 Range；工具改用 pi 的 ExecutionEnv；wrangler 的 `images`/`cpu_ms`/dockerfile 路径三条事实 |
| 四层 × TanStack 落位（单 Worker） | `6s76gV9tF2K` | `ToolRuntime` 框 → `ExecutionEnv（pi 自带）`；`agent-runtime/tools.ts` → `sandbox-env.ts`；`implements（同进程 RPC）` → `跨 DO RPC`；底部加校正说明                                                |
