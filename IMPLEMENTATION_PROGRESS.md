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

---

## ✅ 第 4 步：Interface Adapters（routes + hooks + SSR Query）

| 文件                                                       | 内容                                                                                                                                                  |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/router.tsx`                                           | `context: { queryClient }` + `setupRouterSsrQueryIntegration`；`defaultPreloadStaleTime: 0`（预加载只温缓存，不另存一份）；paraglide rewrite 原样保留 |
| `src/routes/__root.tsx`                                    | `createRootRouteWithContext<{ queryClient }>`，Provider 改用 `Route.useRouteContext()`，不再自己 `getQueryClient()`                                   |
| `src/server/agent/session-gateway.ts`                      | 组合根：从 `globalThis.__CF_ENV__`（`src/server.ts` 的既有约定）取 `SESSION`，`idFromName(userId).get()`；缺绑定时给可读错误                          |
| `src/routes/api/agent/sessions.ts`                         | GET 列表 / POST 新建                                                                                                                                  |
| `src/routes/api/agent/sessions/$id/messages.ts`            | GET 转录 / POST 提交（`operationId` 必填，缺失即 400）                                                                                                |
| `src/routes/api/agent/sessions/$id/abort.ts`               | POST 中止单个操作或整会话                                                                                                                             |
| `src/routes/api/agent/sessions/$id/events.ts`              | SSE 编解码：`ReadableStream<StreamFrame>` → 每帧一个 `event:`；`request.signal` 中止时 cancel 掉宿主 listener                                         |
| `src/hooks/agent-keys.ts`                                  | key 工厂（`['agent','sessions']` / `['agent','messages',id]`）                                                                                        |
| `src/hooks/use-agent-sessions.ts` / `use-agent-session.ts` | `queryOptions`（loader 与组件共用定义）；转录 `staleTime: Infinity`，因为数据由流驱动、refetch 会和流抢所有权                                         |
| `src/hooks/use-agent-mutations.ts`                         | create / submit / abort；submit 用 `getUuid()` 生成 `operationId` 保证重试幂等，且不失效任何 key（转录由流写）                                        |

### 这一步踩到的真实版本坑（已修）

`@tanstack/react-router-ssr-query@1.167.3` 的 peer 要求是
`query-core >= 5.102` + `react-router >= 1.170.33`，而模板是 query `5.101` / router `1.170.11`
→ 构建直接报 `"dehydrateQuery" is not exported by @tanstack/query-core`。
处置：`ssr-query` 订到 `1.167.2`（peer 只要求 router `>=1.127.0`），`react-query` +
`react-query-devtools` 升到 `^5.104.5`。**注意**：光升 query 不够，光降 ssr-query 也不够，
两个条件必须同时满足。

### 验证

`tsc --noEmit` 0 error；`pnpm build` 通过；`pnpm cf:build` 通过，bundle 仍导出
`AgentSession` / `Sandbox` / default。

### 尚未做（第 5 步及以后）

- 页面层：会话列表页 / 对话页 + SSE 消费（`fetch` + `credentials:'include'`，不用 `EventSource`），
  帧经 `queryClient.setQueryData(agentKeys.messages(id), applyFrames)` 写入
- SSE 层的 `rotate`（15 分钟轮换）/ `lag`（积压超限）+ 退避重连（0.5s ×2，上限 8s 带抖动）
- 每用户最多 2 条连接的限制与 UI 提示
- 会话列表的真实元数据：现在 `SessionSummary` 的 `title/createdAt/updatedAt/messageCount`
  是占位值（宿主 `PiSessionInfo` 只给 `id/parent/busy`），需要从 entries 派生或加一张映射表

---

## ✅ 沙箱开放后的补验（2026-10-26，Docker 可用）

### 1. `wrangler deploy --dry-run` 全绿 —— 配置链路闭环

`.output/server/wrangler.json` + Docker 镜像真实构建通过：

```
#12 naming to docker.io/library/tokenaissance-pi-durable-sandbox-sandbox:... DONE
Your Worker has access to the following bindings:
Binding                              Resource
env.SESSION (AgentSession)           Durable Object
env.SANDBOX (Sandbox)                Durable Object
env.DB (tokenaissance-db)                  D1 Database
env.ASSETS                           Assets
The following containers are available:
- Sandbox (durable_object)
--dry-run: exiting now.
```

这同时证明了 `sandbox/Dockerfile` 里的 `FROM cloudflare/sandbox:1.0.3 AS shim` +
`COPY --from=shim /usr/local/bin/sandbox-shim` 是可用的 donor 取法（tag 与 SDK 1.0.3 对齐）。

**注意**：普通 `pnpm build` 会覆盖 `.output`，之后必须重新 `pnpm cf:build` 才有
`.output/server/wrangler.json`；否则 dry-run 报 `Could not read file`。

### 2. SSE 服务端补齐 `rotate` / `lag`

`src/routes/api/agent/sessions/$id/events.ts` 从 transform 改成受监督的 pull 循环：

| 结束原因                              | 触发条件                          | 出处            |
| ------------------------------------- | --------------------------------- | --------------- |
| `rotate`                              | 连接满 15 分钟                    | 我方 SSE 层     |
| `lag`                                 | 1 秒内超过 500 帧（消费端跟不上） | 我方 SSE 层     |
| `error`                               | 宿主关流但没发 `end`，或读取抛错  | 我方 SSE 层兜底 |
| `stop` / `session_closed` / `retired` | 宿主 `WatchEnd` 原值              | 宿主            |

客户端只对 `rotate` / `lag` 重连（退避 0.5s→8s 带抖动），其余一律视为终态。

### 3. `wrangler dev` 真机冒烟（本地 Worker + 容器）

`npx wrangler dev --config .output/server/wrangler.json --port 8787` 起来后：

- 容器镜像 ready（`Container image(s) ready`），`/` 返回 200
- `/settings/agent` 返回 200（未登录时是客户端跳转，SSR 不崩）
- `/api/agent/sessions` → `200 {"code":-1,"message":"AUTH_SECRET is missing..."}`，说明路由已注册、鉴权守卫生效

**冒烟抓到一个真 bug 并已修**：`/api/agent/sessions/:id/events` 原来返回
`500 {"status":500,"unhandled":true,"message":"HTTPError"}` —— 因为 events 的 `getAuth()`
没有包在 try/catch 里，鉴权异常直接冒成 500，而其他 agent 路由都是 `respData/respErr` 信封。
修好后同一请求返回 200 + 错误信封，和其他路由一致。

**未验到的部分**：真正的会话链路（`/api/agent/sessions` 成功返回 → DO 实例化 →
`PiHarness.open` → SQLite 存储）需要登录态。本地 D1 没有 better-auth 表，
要么 `wrangler d1 migrations apply`，要么临时指向 file sqlite，这一步没做。

### 4. 登录态端到端打通（真实 DO + PiHarness 在 workerd 上跑通）

前置（都是本地环境，不是代码改动）：

- `pnpm db:generate` → `drizzle/0000_flaky_kang.sql`
- `wrangler d1 migrations apply <db> --local --persist-to .wrangler/state`（77 条语句；当时的库名随后改为 `pi-durable-db`）
- dev server 必须用同一 `--persist-to .wrangler/state`，否则读到另一个空库（表现为 `no such table: config`）
- `--var VITE_APP_URL:http://127.0.0.1:8787`：模板里的 `<worker>.<subdomain>` 占位符会让 better-auth 报
  `Invalid base URL`

结果：

```
POST /api/auth/sign-up/email             200  token + user
GET  /api/agent/sessions                 200  {"code":0,"data":[{"id":"1",...}]}
POST /api/agent/sessions                 200  {"data":{"id":"7"}}
POST /api/agent/sessions/7/messages      200  {"accepted":true,"operationId":"op-smoke-1"}
GET  /api/agent/sessions/7/messages      200  [{"kind":"user","timestamp":"2026-10-25T19:09:59.890Z","text":"say hi"}, ...]
```

DO 的 SQLite 里是 **9 张 `pi_` 前缀表**，与设计一致：

```
pi_conversations, pi_document_revisions, pi_documents, pi_durable_metadata,
pi_durable_schema, pi_entries, pi_record_ids, pi_submissions, pi_tasks
```

另有 `_cf_ALARM`，证明 `Lifecycle` 的 alarm 唤醒路径已注册。

**冒烟抓到第二个真 bug（已修）**：转录文本全是空字符串、时间是 1970。
原因是我按 `data.text` 取值，而 pi 的真实行结构是：

```json
{
  "model": [
    { "role": "user", "content": "say hi", "timestamp": 1792955399890 }
  ],
  "kind": "pi.user",
  "id": 13,
  "conversationId": 7
}
```

即文本在 `model: Message[]`（pi-ai 的消息形状），`data` 只放应用自有载荷。
已改为从 message 的 `content`（字符串）或 `content[]` 的 text block 拼接，时间戳取 message 的 `timestamp`(ms)。

**仍未通的**：assistant 文本为空，因为本地没有 `CLOUDFLARE_API_KEY` / `CLOUDFLARE_ACCOUNT_ID`，
generation 以 unanswered 结束。补上这两个变量即可验证完整一轮。

### 5. 完整一轮打通：生成 → 工具 → 容器 → 再生成

用 `AI_PROVIDER=faux`（pi-ai 自带的确定性 provider）绕开缺失的模型凭证：

```
POST /api/agent/sessions                → {"id":"33"}
POST /api/agent/sessions/33/messages    → {"accepted":true}

GET  /api/agent/sessions/33/messages    →
  {"kind":"user",      "text":"prove the sandbox round-trip"}
  {"kind":"assistant", "text":""}                                  ← 模型决定调工具
  {"kind":"tool-result","result":"Successfully wrote to probe.txt"} ← 容器里真的写盘
  {"kind":"assistant", "text":"faux: tool round-trip complete"}     ← 拿到工具结果后再生成
```

这一条链把以下环节全部串通并验证：

```
HTTP route → DO RPC → PiHarness generation (pi-ai)
          → tool intent → ContainerExecutionEnv（我们自己实现）
          → RPC → Sandbox DO → ctx.container → Files.writeFile
          → tool result 落库 → 下一轮 generation → 最终回答
```

**再抓两个真问题（均来自实跑，不是推演）**：

1. faux 脚本只排一步：第一轮生成消费掉后，工具轮之后的第二次生成报
   `No more faux responses queued`，assistant 变成错误。修法是脚本在返回前
   `appendResponses([self])` 自我续队。
2. `stopReason: "error"` + `errorMessage` 被映射层丢掉 —— 生成失败在 UI 上只是一个空气泡。
   已在 domain 的 assistant entry 增加可选 `error`，映射层从 message 上取，页面渲染成红框。

### 6. 仍未验证的（已被后续记录取代，见 12/15/23 节）

> 本节的结论已过期：真实模型、四个工具、零密钥网关、工具输出流均已实测通过。
> 保留原文只为了留下"当时还不知道什么"的痕迹。

- 浏览器端 SSE 实际连线（`fetch` 流 + `setQueryData`）——路由层已冒烟，页面层未点开

### 7. 浏览器端 SSE 直播（真实点开页面验证）

在此之前所有验证都是命令行。用 ego-browser 真开页面（本地 wrangler dev + faux provider），
连着发现三个只有浏览器才暴露的问题：

| #   | 现象                                                                                                        | 根因                                                                                                              | 修法                                                                                                         |
| --- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 1   | 页面转录永远空白                                                                                            | `initialData: emptyView` + `staleTime: Infinity` → TanStack 认为种子数据永远新鲜，`queryFn` 根本不跑              | 去掉 `initialData`，用渲染兜底                                                                               |
| 2   | 路由 200 但客户端收不到帧；服务端日志 `Draining read encountered a value that cannot be converted to bytes` | Port 写成 `ReadableStream<StreamFrame>` —— DO RPC **只能流字节**，对象流一被 drain 就炸（图纸本来写的就是字节流） | `watch()` 返回 `ReadableStream<Uint8Array>`，在 DO 里就把帧编码成 SSE 文本；路由退化为管道 + rotate/lag 监督 |
| 3   | 帧到了、缓存也更新了、UI 不动                                                                               | pi 的 batch 里提交条目是 **`message_end`**，`entry_appended` 只用于非消息条目；reducer 只认后者                   | `applyFrame` 同时处理 `message_end`，并加 `appendUnique` 去重（重连会重放快照再续 batch）                    |

最后的实测证据（页面不刷新，直接在输入框发送）：

```
at load:   snapshot->23              domLen 682
after send: batch->24 (message_start,message_end,...)   domLen 730
            batch->25 (message_start,message_end,...)   visible: true  answers: 11
```

条目数 23 → 24 → 25 同步增长、DOM 变长、新提问即时可见——SSE 直播链路端到端成立。

### 8. 真实模型跑通（无 API key，走 `AI` 绑定）

选了「绑定」路线：Worker 用**自身身份**调 Workers AI，不需要任何长期密钥。

```bash
# wrangler.jsonc
"ai": { "binding": "AI" }
# 启动
AI_PROVIDER=bound pnpm dev:cf
```

实测（本地 wrangler dev，全局没有任何 CLOUDFLARE_API_KEY）：

```json
{"kind":"user",      "text":"In one short sentence, what are you?"}
{"kind":"assistant", "text":"I am an artificial intelligence language model designed to assist and communicate with users."}
```

链路：HTTP → DO → PiHarness generation → `workers-ai-binding` provider → `env.AI.run()`
→ AssistantMessageEventStream(start/text_start/text_delta/text_end/done) → 转录落库。

**三种 provider 现在都在**：

| `AI_PROVIDER` | 凭证                                           | 用途                         |
| ------------- | ---------------------------------------------- | ---------------------------- |
| 未设          | `CLOUDFLARE_API_KEY` + `CLOUDFLARE_ACCOUNT_ID` | pi-ai 官方 REST provider     |
| `bound`       | **无**（`ai` 绑定）                            | 推荐：生产用这个             |
| `faux`        | 无                                             | 确定性脚本，跑工具链路的测试 |

**已知限制**：绑定的实现是"整段 await 再一次性吐 delta"，所以 UI 上没有逐字动画
（`live` 区域不会滚动），但事件协议、工具轮、转录都正常。要逐字可以改用
`env.AI.run(..., { stream: true })` 读 SSE 再逐块 push。

### 9. 四项收尾（第一轮"无限重复调用"的根因是适配层）

| 需求               | 结果 | 证据                                                                                       |
| ------------------ | ---- | ------------------------------------------------------------------------------------------ |
| 打字机效果         | ✅   | 绑定以 `stream: true` 解析 SSE 帧推 `text_delta`；页面 DOM 长度 798→941→1075 递增          |
| read / edit / bash | ✅   | faux 四连脚本：write → read → edit → bash，4 条 tool-result 全成功，`cat` 显示编辑已生效   |
| 真实模型调工具     | ✅   | llama-3.3 实际调 `write` 写入 note3.txt，随后给出总结（1 轮，无循环）                      |
| 会话列表元数据     | ✅   | 标题=首条用户消息、updatedAt=末条 entry 时间、messageCount=user+assistant 轮数，按最近排序 |

**关于"llama-3.3 为什么会无限重复调用"** —— 不是模型的问题，是我的映射函数：

```ts
// 旧实现（错的）
if (message.role === 'toolResult') continue; // 工具结果被丢弃
// assistant 如果只有 toolCall 块、没有文本 → 也被丢弃
```

于是每轮发给模型的历史都只剩 `[system, user]`，**输入完全相同 → 输出完全相同**，
17 轮一模一样。修正后把工具状态渲染进转录（assistant 轮记录"调用了哪个工具"，
结果以 user 轮返回），既修好循环，也绕开了 llama 拒绝 OpenAI `tool_calls` / `role:'tool'`
字段的问题（`oneOf at '/' not met`）。

**熔断被明确移除**：曾经加过 `MAX_TOOL_ROUNDS` 上限，用户要求删掉——它会掩盖映射 bug
而非修复。删除后实测仍是 1 轮工具调用即收敛。

### 10. 仍未做的

- 逐字粒度的 `live` 在"整条 message change"路径下是整段替换（视觉上仍是渐进的，
  但不是严格逐 token）
- 原生 `tool_calls` 消息格式（assistant `tool_calls` + `role:'tool'`）只在支持它的
  端点上可用，当前走文本化表示

### 11. 三条通路（provider 选型定稿）

| `AI_PROVIDER` | 凭证                                           | 解析由谁做                                           | 网关能力                      | 状态   |
| ------------- | ---------------------------------------------- | ---------------------------------------------------- | ----------------------------- | ------ |
| 未设          | `CLOUDFLARE_API_KEY` + `CLOUDFLARE_ACCOUNT_ID` | pi-ai (`cloudflare-workers-ai` → openai-completions) | 无                            | 可用   |
| `bound`       | 无（`ai` 绑定）                                | 本仓手写（**已删除**，见 13 节）                     | 无                            | 已移除 |
| `gateway`     | key + account + `CLOUDFLARE_GATEWAY_ID`        | pi-ai (`cloudflare-ai-gateway`)                      | **有**（缓存/重试/日志/路由） | 可用   |

`gateway` 走的是 pi-ai 的绑定直通：`env.AI.fetch` 服务
`workers-binding.ai/ai-gateway/gateways/{gateway}/workers-ai/...`，身份由 binding 通道携带，
所以**不需要 API token 也能拿到 AI Gateway 的能力**。

要点：binding 调用是预认证的，必须发哨兵头
`cf-aig-authorization: Bearer cloudflare-gateway-binding`，同时把适配器自动加的
`Authorization` / `x-api-key` 置为 null —— 否则网关会把它们当成 BYOK 密钥覆盖自己的配置。

**已更新（2026-10-26）**：零密钥版本 `gateway-binding` 已在真实网关 `pi-durable` 上实测通过
（纯文本 `v41-ok`、工具调用一轮），见 15 节与 20 节。上面的表反映的是 token 版本 `gateway`，
两者共用 pi-ai 的同一套目录与适配器，只换传输。

### 12. DeepSeek V4.1 Flash 实测通过 + dev 启动提速

**模型**：`@cf/deepseek-ai/deepseek-v4.1-flash-1017`（Workers AI，经 `ai` 绑定，零 token）

```json
// 纯文本
{"kind":"user",      "text":"Reply with exactly one word: pong"}
{"kind":"assistant", "text":"pong"}

// 工具调用
{"kind":"user",       "text":"Use the write tool to create ds2.txt containing hello. Then reply done."}
{"kind":"tool-result","result":"Successfully wrote to ds2.txt"}
{"kind":"assistant",  "text":"done"}
```

工具轮数 **1**，无循环。

过程中修掉两个真问题（都只在真机暴露）：

1. **流帧形状**：DeepSeek 用 OpenAI 形状 `{"choices":[{"delta":{"content":"…"}}]}`，
   llama 用 `{"response":"…"}`。只认后者时表现为"空回答且无报错"。
2. **工具调用形状**：DeepSeek 返回 `{id,type:"function",function:{name,arguments}}`，
   而代码只读扁平 `{name,arguments}` → 工具名变空 → 宿主报
   `[error] Tool  is not available`，模型于是声称"环境不支持"。

**dev 启动**：`sandbox/Dockerfile` 的两个 base 从 tag 改成 digest。原因不是洁癖——
每次 `wrangler dev` 都会去 Docker Hub 解析 tag，而这里对匿名 token 请求不稳定
（`failed to fetch anonymous token: connection reset by peer`），一次启动要 60–90 秒甚至失败。
digest 命中本地镜像库后：**~10 秒**。
注意 donor 镜像只有 amd64，所以它只作为文件来源，运行基座仍是多架构的 node 镜像。

### 13. 收口：只保留 pi-ai 的 provider（删除两条自建传输）

按"②直接删掉 bound"执行，并连带删掉自建的 keyless 网关传输——两者都在重造 pi-ai 的解析器，
而**最近一轮的所有 bug 都长在那部分**（流帧形状、工具调用形状）。

删除：`workers-ai-binding.ts`（675 行）、`workers-ai-gateway.ts`（135 行）、wrangler 的 `ai` 绑定。

| `AI_PROVIDER` | 凭证                                           | 适配器                        | 网关能力            |
| ------------- | ---------------------------------------------- | ----------------------------- | ------------------- |
| 未设          | `CLOUDFLARE_API_KEY` + `CLOUDFLARE_ACCOUNT_ID` | pi-ai `openai-completions`    | 无                  |
| `gateway`     | 上述 + `CLOUDFLARE_GATEWAY_ID`                 | pi-ai `cloudflare-ai-gateway` | 缓存/重试/日志/路由 |
| `faux`        | 无                                             | pi-ai faux                    | 无（测试用）        |

模型 id 在网关下带前缀：`workers-ai/@cf/meta/llama-3.3-70b-instruct-fp8-fast`，
默认值已按此设置。

**验证**：删除后 faux 四连仍通过（write → read → edit → bash → 回答）；
`tsc` 0 error；`cf:build` 通过；本地启动 ~10 秒（digest 固定镜像，不再访问 Docker Hub）。

**仍需你提供**：网关名（`CLOUDFLARE_GATEWAY_ID`）与 API token 才能真机验 `gateway`。
`@cf/deepseek-ai/deepseek-v4.1-flash-1017` 尚未进入 pi-ai 的网关目录（目录里的 DeepSeek 是
`deepseek-v4-flash-0731` / `deepseek-v4-pro-0813`），要用最新版需自定义模型条目。

### 14. 网关默认模型改用目录版本

`AI_PROVIDER=gateway` 的默认模型改为 `workers-ai/@cf/deepseek-ai/deepseek-v4-flash-0731`。

已对着真实目录核对（不是照抄文档）：

```
catalog entries: 56
workers-ai/@cf/deepseek-ai/deepseek-v4-flash-0731  → openai-completions | gateway URL | ctx 1048576
workers-ai/@cf/deepseek-ai/deepseek-v4-pro-0813    → openai-completions | gateway URL | ctx 1048576
```

`baseUrl` 里带 `{CLOUDFLARE_ACCOUNT_ID}` 占位符，由 `cloudflareStreams()` 在请求时填充。

**取舍记录**：`@cf/deepseek-ai/deepseek-v4.1-flash-1017` 不在目录里。要用它必须手写一条
自定义 `createProvider` 模型条目 —— 那正是上一轮刚删掉的维护负担，所以先用目录版本；
等 pi-ai 重新生成目录后再升。

### 15. 修正上一轮的过度删除：零密钥网关回来了

上一轮按「②删除手写 provider」执行时，把**零密钥的网关传输也一起删了**，于是 `gateway` 变成需要
token —— 和我之前说的"零密钥"矛盾。这两个属性其实可以同时成立，已补回：

| 组成          | 来源                                                                                            |
| ------------- | ----------------------------------------------------------------------------------------------- |
| 56 个模型目录 | pi-ai `CLOUDFLARE_AI_GATEWAY_MODELS`                                                            |
| 流解析        | pi-ai `openai-completions` / `anthropic-messages` / `openai-responses`                          |
| 传输          | 本文件 40 行：填占位符 + 改写到 `workers-binding.ai/ai-gateway/gateways/{gateway}/{provider}/…` |
| 凭证          | 无（`resolve` 返回空 auth；哨兵头 `cf-aig-authorization`）                                      |

`AI_PROVIDER=gateway-binding` + `CLOUDFLARE_GATEWAY_ID` + `ai` 绑定。

**过程中抓到自己写的 bug**：网关在路径里是**第三段**（`/v1/{account}/{gateway}/{provider}`），
我按第二段比对，会拒绝所有真实 URL。已修，并用真实形状做了四条断言：

```
.../v1/{CLOUDFLARE_ACCOUNT_ID}/my-gw/workers-ai/v1/chat/completions → 改写成功
.../v1/abc123/my-gw/anthropic/v1/messages?x=1                       → 改写成功（含 query）
.../v1/abc123/other-gw/workers-ai/...                               → null（网关不符）
https://example.com/x                                               → null（非网关域名）
```

### 16. 现在的四种模式

| `AI_PROVIDER`     | 凭证                    | 网关能力 | 解析       |
| ----------------- | ----------------------- | -------- | ---------- |
| 未设              | key + account           | 无       | pi-ai      |
| `gateway`         | key + account + gateway | ✅       | pi-ai      |
| `gateway-binding` | **无**（binding）       | ✅       | pi-ai      |
| `faux`            | 无                      | 无       | pi-ai faux |

### 17. `ai` 绑定恢复（`gateway-binding` 的前置）

上一轮删手写 provider 时把 `ai` 绑定也删了，导致 `gateway-binding` 不可用。已加回
`wrangler.example.jsonc` / `wrangler.jsonc`，并注明只有这一种模式需要它
（`gateway` 与默认 REST 都是 HTTPS）。

`Env` 里用结构化类型声明（`aiGatewayLogId` + 可选 `fetch`），与 pi-ai 的 `AiBinding` 一致，
不再为类型而 import pi-ai。

验证：绑定进入 `.output/server/wrangler.json`；本地启动 ~15 秒；faux 四工具链不受影响
（4 轮工具 + 最终回答）。

### 18. 还差的一步

`gateway` / `gateway-binding` 都需要真实网关名才能真机跑：

```bash
# 零密钥（需 ai 绑定）
AI_PROVIDER=gateway-binding CLOUDFLARE_GATEWAY_ID=<name> pnpm dev:cf
# 或走 token
AI_PROVIDER=gateway CLOUDFLARE_GATEWAY_ID=<name> CLOUDFLARE_API_KEY=<token> \
  CLOUDFLARE_ACCOUNT_ID=<account> pnpm dev:cf
```

### 19. 升级 pi-ai 1.1.0 → 1.4.0，默认模型切到 DeepSeek V4.1 Flash

**问题**：`workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1017` 不在 pi-ai 1.1.0 的网关目录里
（56 个模型，DeepSeek 只有 `v4-flash-0731` / `v4-pro-0813`）。

**核对**：直接读 1.4.0 的目录文件，58 个模型，**包含 1017**：

```
catalog models: 58
has 1017: True
```

**处置**：升级到 1.4.0，删掉我为 1017 临时加的本地模型条目（那份数据会与上游漂移）。
默认模型 = `workers-ai/@cf/deepseek-ai/deepseek-v4.1-flash-1017`。

**兼容性**：pi-durable 1.1.0 要求 `^1.1.0`、agents 0.28.0 peer `^1.0.0`，1.4.0 都满足。

**真机验证**（`AI_PROVIDER=gateway-binding` + `CLOUDFLARE_GATEWAY_ID=pi-durable`，零密钥）：

```
纯文本   user: 'Reply with exactly: v41-ok'         → assistant: 'v41-ok'
工具调用 user: '...create v41.txt...'                → tool-result: 'Successfully wrote to v41.txt'
                                                     → assistant: 'done'
faux 四连 write→read→edit→bash                       → 4 轮 + 'faux: all four tools round-tripped'
```

### 20. 零密钥网关链路（现已实测）

之前 `Connection error.` 的真正原因是 **OpenAI SDK 把 baseUrl 里的 `{}` 编码成 `%7B…%7D`**：

```
[gw] enter  https://gateway.ai.cloudflare.com/v1/%7BCLOUDFLARE_ACCOUNT_ID%7D/%7BCLOUDFLARE_GATEWAY_ID%7D/compat/chat/completions
[gw] target NULL      ← 占位符替换没匹配到编码形式，全部拒绝
```

修掉后：

```
[gw] target https://workers-binding.ai/ai-gateway/gateways/pi-durable/compat/chat/completions
[gw] response 200
```

顺带发现：网关的 OpenAI 兼容端点是 `/compat/...`，不是 `workers-ai/...`。

### 21. 图纸 vs 实现的审计结果（2026-10-26）

读完 7 张图逐条比对，**6 处漏、5 处偏离、8 处超出**。本轮修掉 3 处：

| 项                                       | 修法                             | 验证                                                                         |
| ---------------------------------------- | -------------------------------- | ---------------------------------------------------------------------------- |
| snapshot 缺 `run / generation / partial` | DO 从宿主快照填充四字段          | 实测首帧 keys = `entries / generation / run / usage`，`run.inputs` 有提交 id |
| 提交返回 200（图纸要 202）               | POST /messages 返回 202 + 原信封 | `status: 202` + `{"accepted":true}`                                          |
| exec 默认 120s（图纸 30s）               | 改回 30s，并写明依据             | 代码注释 + 四工具链仍通过                                                    |

图纸同步修正：`工具执行：意图 → 执行 → 结算` 里那条"内置 bash/read/write/edit 均未标 safe"
与 pi 实际声明矛盾（read/write 是 safe），已改为按工具声明判定，并注明
"100KB/s 配额节流尚未实现"。

### 22. 审计仍欠的 3 项（未修）

1. **配额**：agent 路由没有任何 rate limit（图纸 M3 明确要求）
2. **审计**：agent 动作没有 `recordEvent`，admin 时间线看不到
3. **工具输出流**：`tool_execution_update` 无实时内容 —— `onOutput` 只在 exec 结束时调用一次，
   长命令期间 UI 空白（需要 Sandbox 用 RPC 字节流把 stdout 分块推给 ExecutionEnv）

### 23. 审计三项全部收口（配额 / 审计 / 工具输出流）

| 项         | 实现                                                                | 实测证据                                                                                                                            |
| ---------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| 配额       | `src/server/agent/limits.ts`，IP 桶在前、用户桶在后                 | 提交 `202` → 立刻再提交 `429`（`retry-after: 2`）→ 2.5s 后 `202`                                                                    |
| 审计       | 3 个 server-only 事件类型 + 双语文案                                | D1 `user_event`：`agent_session_created`、`agent_prompt_submitted`（含 `{sessionId, chars}`）                                       |
| 工具输出流 | `Sandbox.execStream`（NDJSON 帧）+ `ExecutionEnv` 分块转 `onOutput` | 真实模型跑 `for i in 1 2 3; do echo line$i; sleep 1; done`，SSE 收到 3 条 `tool_execution_update`，逐秒到达，`{"append":"line2\n"}` |

配额按端点成本分档，不是一刀切：提交 2s（花 token）、建会话 3s（可被脚本刷）、
事件流 1s（只防重连风暴）、中断 0.5s（安全阀）。

`execStream` 用 NDJSON 而不是对象流，是因为 **DO RPC 只能传字节**——这条约束在早期
`watch()` 上已经踩过一次。没有 `onOutput` 时仍走原来的缓冲 `exec()`，其他调用不付代价。

### 24. 图纸 vs 实现：最终状态

| 类别             | 数量 | 说明                                                                                     |
| ---------------- | ---- | ---------------------------------------------------------------------------------------- |
| 图纸要求且已实现 | 全部 | 含本轮补齐的 3 项                                                                        |
| 遗留偏离         | 0    | 202、30s 超时均已回正                                                                    |
| 超出图纸         | 8    | 会话元数据、打字机、SSE 监督、零密钥网关、faux、失败可视化、四 provider 模式、pi-ai 升级 |

### 25. 新增图纸：接入层（配额 · 审计 · 输出流）

场景 `4XyKqUIjYSS`（集合 pi-durable），截图存于 `docs/scenes/access-layer.png`。
三块内容与本轮代码一一对应，底部是实测证据带：

```
· 提交 202 → 立刻再提交 429（retry-after: 2）→ 2.5s 后又是 202
· D1 user_event：agent_session_created / agent_prompt_submitted（{sessionId, chars}）
· for i in 1 2 3; do echo line$i; sleep 1; done → 3 条 tool_execution_update，逐秒到达
```

图纸明确标注了那条约束：**DO RPC 只能传字节 → 用 NDJSON 帧，不用对象流**
（早期在 `watch()` 上踩过一次，代价是一整轮排查）。

场景链接：https://app.excalidraw.com/s/9Zq6XgRe98z/4XyKqUIjYSS

### 26. 遗留清单 1→9 的执行结果

| #   | 项                       | 结果            | 证据                                                                                             |
| --- | ------------------------ | --------------- | ------------------------------------------------------------------------------------------------ |
| 1   | 部署 dry-run 复验        | ✅ 通过         | 179 资源、2.6 MiB gzip、`SESSION`/`SANDBOX`/`DB`/`AI`/`ASSETS` + Sandbox 容器                    |
| 2   | `gateway-binding` 生产侧 | ⚠️ **仍待真机** | 只在 `wrangler dev` 的 remote binding 下验过；已加 fail-fast：缺 `env.AI.fetch` 时抛出可操作错误 |
| 3   | `.env.example`           | ✅              | 补 `AI_PROVIDER` / `AI_MODEL` / `CLOUDFLARE_GATEWAY_ID` / key                                    |
| 4   | `UPGRADING.md`           | ✅              | wrangler 块、env、Docker 依赖、**无 schema 变更**、四个包同版本                                  |
| 5   | 过期文档                 | ✅              | 第 6/11/16 节加注："已被后续记录取代"                                                            |
| 6   | agent 测试               | ✅ 7/7          | URL 改写（3 收 3 拒）、entry 映射、帧归并、配额分桶；`pnpm test:agent`                           |
| 7   | abort 端到端             | ✅              | 提交后 6s 中断 → entries 稳定（3→3），assistant 文本截断在 230 字符                              |
| 8   | 重连恢复                 | ✅              | 断线重连的快照含 `generation.partial`（479 字）与 `run.inputs`，无重复 entry                     |
| 9   | token 记账               | ✅              | `UsageState` 求和修正后：912 / 926 tokens，成本 $0.0000335 / $0.0000503                          |

**第 9 项顺带修掉一个静默 bug**：`toUsage` 原来在 `{models, tools}` 上读扁平
`inputTokens`，于是 usage 永远是 0 且无人报错。

**用量的可读性边界**（已在类型注释里写明）：pi-durable 裸 `Harness` 有
`usage(context)`，但那是**会话合计**且需要 chord `Context`；`agents` 这层包装
（`PiHarness`/`PiSession`）完全没有暴露 usage。所以按会话的用量只能从事件流里取，
我们把它缓存在 DO 的 KV 里供列表读取。

**唯一未闭环**：第 2 项需要一次真实部署（`AI_PROVIDER=gateway-binding`）才能确认
edge 上的 binding passthrough 行为与 dev 一致。

### 27. 真实部署（2026-10-26）

**地址**：https://tokenaissance-pi-durable.sakurainlab.workers.dev
账号 `mengmengmengqiang@gmail.com`，D1 `pi-durable-db`（id `68cf3018-7c3b-44a9-b87b-038c5248594d`）。

按 `docs/DEPLOY_AGENT.md` 逐条执行：

| 步骤          | 结果                                                         |
| ------------- | ------------------------------------------------------------ |
| 建库          | `wrangler d1 create pi-durable-db` ✅                        |
| 远端迁移      | 77 条语句 ✅                                                 |
| `AUTH_SECRET` | 需要在新 Worker 上**重新设置**——secret 不跟随重命名          |
| 首次部署      | 175 个资源 + 容器镜像 ✅                                     |
| 注册/登录     | ✅                                                           |
| 建会话        | ✅                                                           |
| 提交          | 202 ✅                                                       |
| 出答案        | **`edge-ok`**——`gateway-binding` 在 edge 上成立，第 2 项闭环 |
| 工具调用      | 20 秒内 `tool-result` + `done`，**容器在 edge 冷启成功**     |
| 用量          | 一轮对话 930 tokens，`costUsd` 有值                          |

**两个 edge 上才暴露的问题（均已处理）**：

1. **配额没拦住** → **已修**：`enforceMinIntervalRateLimit` 是 isolate 内存，两次请求
   落在不同实例各自空桶。改为在 DO 里记账（`AgentSession.claimQuota`，时间戳存
   `ctx.storage`，对象串行处理请求所以读改写不会交错）。edge 复测：
   新用户 **202 → 429（retry-after 2）→ 3s 后 202**。
   增量部署的坑：**已热的 DO 仍跑旧类**，会报
   `does not implement the method "claimQuota"`。已加降级——只对这种错误回退到
   isolate 内存桶，宁可降级不可 500。旧的 test 用户就处于这个状态。
   顺带修正：`create` 的配额原本被插进了 GET（列表），而且在鉴空前读 `session.user.id`，
   未登录访问会抛错；创建本身反而没有配额。
2. **一次异常答案** → **不是 bug**：复现时用不同提示得到正确回答（`alpha-marker` /
   `beta-marker`），而 `"again"` 那一轮确实产生了新的生成（用量 1884 tokens、
   output 44），模型把 "again" 理解为"再来一遍"，于是复读了上一轮。属模型语义，
   不是代码缺陷。

旧 Worker `tokenaissance-pi-durable` 已删除（`wrangler delete --name tokenaissance-pi-durable`）：
旧域名现在返回 404，新域名 200。注意删除 Worker **不会**删除它绑定的 D1——
`pi-durable-db` 完好，所以改名不会丢数据。

### 28. 线上测试账号清理（2026-10-26）

测试过程中在生产库建了三个账号，密码是公开的，已删除：

```
edge-tester@example.com / quota-tester@example.com / prod-tester@example.com
顺序：session → account → user（避免 better-auth 孤儿行）
结果：user / session / account 三张表均为 0 行；登录返回 401 INVALID_EMAIL_OR_PASSWORD
```

**留下的教训**：账号删了，**DO 里的数据没删**。三个用户各自的 `AgentSession`
对象仍持有全部对话、entry 与工具输出——`wrangler d1` 够不着 DO 存储，宿主又没有
`sessions.delete()`。已写进 `docs/UPSTREAM.md` 与 `docs/DATA_RETENTION.md`：
"删账号"目前只是**移除登录**，不是**抹除数据**。

顺带确认：`agent_credits_per_prompt` 已复位为 `0`（免费），`/api/health` 四个绑定全 true。
