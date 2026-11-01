# 架构设计：Clean Architecture × TanStack Start × Cloudflare

> 代码基线：**保留上游历史**的独立仓库 `tokenaissance-pi-durable`（起点 `tokenaissance-pi-durable@main` `0a72d94`），工作分支 **`dev`**。
> 运行时依据：`docs/DESIGN.md`（协议 / 状态机 / 容器 / 验收）。本文只管**代码怎么分层、怎么落位**。
> 模板规矩以仓库根 `AGENTS.md` 为准（modules 纯度、api-client、respData/respErr、`pnpm build` 必须过）。

---

## 1. 诊断（先问再开方）

| 维度   | 现在                                                                   | 结论                                      |
| ------ | ---------------------------------------------------------------------- | ----------------------------------------- |
| 规模   | 单人项目；一个 TanStack Start 应用 + 一个 Agent 运行时（同 Worker 内） | 不拆服务                                  |
| 变化轴 | ① 会话协议（pi-durable 升级）② 工具执行（sandbox）③ 模板既有 SaaS 功能 | 三条轴频率不同 → 只在 `agent` 边界内分层  |
| 并发   | 1 用户 1 个 DO；SSE ≤2 条/用户                                         | 不需要 CQRS / 事件总线                    |
| 团队   | 1–2 人                                                                 | 按"变化原因"聚合（CCP），不按技术名词铺开 |

**已验证的接缝**：Web 请求 ↔ DO 是进程内 RPC 边界；工具执行器是唯一外部执行器。只有这两处值得 Port。其余（pi-ai、Drizzle、better-auth、TanStack Query）**不抽象**。

---

## 2. 部署拓扑：一个 Worker

```
Browser
  │  HTTPS + SSE
  ▼
Worker（一次 wrangler deploy）
  ├─ TanStack Start / Nitro（SSR、API routes、SSE、better-auth、Drizzle）
  ├─ AgentSession DO（PiHarness，一用户一 DO）
  └─ Sandbox DO → Container（sandbox-shim + /workspace）
```

### DO 类从 `exports.cloudflare.ts` 导出

Nitro 的 `cloudflare_module` preset 会**自动探测仓库根的 `exports.cloudflare.ts`**，生成虚拟入口：

```js
// node_modules/nitro/dist/_presets.mjs:581-600
export * from '<exports.cloudflare.ts>';
export * from '<serverEntry>'; // src/server.ts（带 paraglideMiddleware 的请求处理器）
export { default } from '<serverEntry>';
```

所以：

- **不要**把 DO 类加到 `src/server.ts`（它是 Nitro 的 serverEntry，default 里包着 `paraglideMiddleware`，绕开会掉 i18n）；
- **要**在仓库根新建 `exports.cloudflare.ts`，只放具名导出。

```ts
// exports.cloudflare.ts（仓库根）
export { AgentSession } from './src/core/agent-runtime/agent-session';
export { Sandbox } from './src/core/agent-runtime/sandbox';
```

```jsonc
// wrangler.example.jsonc（tracked；wrangler.jsonc 在 .gitignore 里）
"durable_objects": { "bindings": [
  { "name": "SESSION", "class_name": "AgentSession" },
  { "name": "SANDBOX", "class_name": "Sandbox" }
]},
"containers": [{ "class_name": "Sandbox", "scheduling_policy": "durable_object",
                 "images": { "sandbox": { "dockerfile": "./sandbox/Dockerfile" } } }],
"migrations": [{ "tag": "v1", "new_sqlite_classes": ["AgentSession", "Sandbox"] }]
```

**验收**：`pnpm cf:build` 后 `grep -c "AgentSession" .output/server/index.mjs` ≥ 1，或 `wrangler deploy --dry-run` 通过。

> 「两个 Worker + service binding」已作废：那是基于「Nitro 产物只导出 fetch」的错误假设。

---

### 2.1 沙箱边界：大脑在外，手在内

判据只有一条：**代码跑在哪个对象里**。`AgentSession` 是普通 DO（无容器），`Sandbox` 才持有容器。

**粒度：一个会话一个容器。** `Sandbox` 由 `getByName(<用户 id>:<会话 id>)` 寻址——所以
工作区 `bash`、`read`/`write`、预览端点 `GET …/files`、移除会话都指向同一个容器，别的会话
看不到它。

> 用户 id 曾经不在名字里，那是个事故：pi 的会话 id 是**每个用户各自从 1 开始数**的
> （存在该用户的 `AgentSession` 里），而 DO 命名空间是全局的，于是 `getByName("7")` 是
> **所有用户**的第 7 条会话。dev 实测过一次：11 个账号共用同一个工作区，
> `GET /api/agent/sessions/7/files` 谁都能读。R2 前缀 `workspaces/<会话 id>/` 同理互相覆盖。
> 现在的名字由调用者的用户 id 拼出来（`addressing.ts`），URL 仍是 `/agent/7`。
> dev 实测（0.2.6 部署后）：新建的两个账号各自都有会话 `7`，A 在里面写了 `iso-proof.txt`，
> 用 `GET /api/agent/sessions/7/files?dir=` 读——A 看到 `iso-proof.txt`（10 B），B 看到空列表。
> 同一条 URL、同一个会话号，两个工作区。

冷启动有两条量，引用时不要混。

**容器本身**：`pnpm verify:sandbox`（0.2.5 起）。它对一个真容器起 `wrangler dev`，`destroy()`
之后计时一次 `exec`，并顺带断言 `HOME`、R2 往返和工作区大小。它量的是容器，不是用户。
早于 0.2.5 的版本用一条诊断路由 `/api/agent/sandbox-probe`（0.2.5 已删：任何登录用户都能打，
而 `verify:sandbox` 能回答同样的问题且不必对外暴露一个诊断面）。

**用户实际等待**：`node scripts/bench-cold-start.mjs --runs 3`，它注册（或登录）一个账号、建一条
会话，然后从提交 prompt 量到 202 / 首帧 / `run_end`；同一会话第一次是冷样本，其余是热样本。
脚本只走用户路径，不再查任何诊断路由。

> 历史样本（dev，会话 7，三次，用已删除的探针路由测得）：`endToEndMs` **1,346 / 1,353 /
> 1,408 ms**，`exec` 91–159 ms；热路径 181–244 ms（`exec` 7–8 ms）；首次测量（会话 446）
> 1.44 s。这是**探针量**：量的是「路由 → DO → 一次 `exec`」，不含模型调用和工作区还原，
> **不是 prompt 端到端**。引用成"用户冷启动"是错的——见下面 0.5–1.5 s 的那组数。

**prompt 路径实测**（dev，2026-10-27，部署 `16724cad`）。四个新会话各取一个冷样本（ms）：

| 冷样本 |    202 |   首帧 | `run_end` | `bash` 工具 |
| -----: | -----: | -----: | --------: | ----------: |
|      1 | 12,859 | 12,867 |    18,467 |         360 |
|      2 |  1,538 |  1,489 |     6,637 |          90 |
|      3 |    557 |    507 |     6,137 |         149 |
|      4 |    529 |    470 |     5,460 |         310 |

热样本（同一会话的后续提交）：202 485–2,044 ms、首帧 439–2,043 ms、`run_end` 2,758–11,998 ms、
`bash` 8–90 ms。第一个冷样本的 12.9 s 看起来是部署后第一次起容器（镜像还没缓存在那台机器
上），之后三次冷启动是 1.5 / 0.56 / 0.53 s。冷启动落在 202 还是落在首次 `bash`，取决于
`submit()` 里的 `syncDown` / `workspaceBytes` 有没有等到容器就绪：`syncDown` 把失败 `.catch`
掉了，于是也可能「先失败、容器在后台继续起」——0.53 s 那次启动与模型首 token 重叠，所以
`bash` 反而花了 310 ms；1.5 s 那次在 202 里就把容器等起来了（`bash` 90 ms）；0.56 s 那次两者
各占一半（`bash` 149 ms）。`run_end` 之间的差额主要是模型生成，与容器无关。容器只冷启动一次，
之后 10 分钟内都是热路径。

一次冷样本的模型 152 s 才结束、一个工具都没调（`ok:false`，脚本退出 1）：这是模型侧的抖动，
不是容器；脚本把「没有 `bash` 工具」的样本判为失败并给出模型最后一句（`reply`），重跑即可。

复现：

```bash
node scripts/bench-cold-start.mjs                 # 默认 dev，URL 取 .env.development 的 VITE_APP_URL
node scripts/bench-cold-start.mjs --runs 4
node scripts/bench-cold-start.mjs --email bench-cold-x@example.com --password '…'
node scripts/bench-cold-start.mjs https://<host> --runs 3   # 指定别处
```

不带 `--email` 时脚本自己注册 `bench-cold-<random>@example.com` 并打印这个地址以便回收；每次
采样都花模型 token，credits 由部署的 `agent_credits_per_prompt` 决定。**生产环境不要顺手跑**：
那里注册账号花真 credits，账号和会话都会留下；脚本只要目标 host 命中 `.env.production` 就拒绝，
确需时显式加 `--allow-production`。容器本身的那条量用 `pnpm verify:sandbox`，不在这个脚本里。

**移除会话 = 标记 + 释放沙盒，两步。** `remove()` 在一次 `storage.put` 里落下墓碑
`deleted:<id>` 与 `purge-pending:<id>` 意图（转写保留），然后 `dispose()`：停容器 +
清空该对象的存储。拆除失败的意图在对象下次启动时重试，两个非 live 状态（`deleting` /
`gone`）的读取一律被拒——状态机与顺序见 `docs/DATA_RETENTION.md`。**没有单独的"删工作区"
步骤**——容器磁盘是临时的，停掉即丢弃（实测：写入文件 → `destroy` → 重启 → 文件
`File not found`）；再加一步反而会把已停止的容器唤醒，只为删掉即将丢弃的文件。实测
（dev，会话 38）：移除前 `running: true`，移除后 `running: false`。

工作区就是容器的 `/workspace` 本身，没有 `<会话 id>` 子目录——一个容器只服务一个会话，
没有"父目录"可逃逸，因此也不再需要挂载命名空间、路径归一或 shell 写法兼容。

**工作区边界（实测）**：`read` / `read_image` / 预览 / `write` 走的 RPC 路径在解析路径后逐段
`lstat`，任何一段是 symlink 就拒绝——实测 `alias.png -> swatch.png` 触发
`symlink refused: alias.png`。**但 bash 里的 `cat link.txt` 仍会跟随**：guard 保护的是我们的
RPC 通道，不是容器内的 shell。容器里没有用户凭据，只有镜像本身与该会话的工作区，这是可接受
的残余面；要彻底关闭需要在镜像层做 mount 命名空间，不值得。

**移除的顺序由 `performRemoval` 固定**（标记 deleted → 删 R2 前缀 → dispose），三步以注入的
形式传入，顺序与失败行为都有测试。这条曾经无声失效：`removeBackup` 的调用被一次注释改写吃掉，
CHANGELOG 与图上都已经写了"会删前缀"。现在改顺序或去掉某步会让 `tests/removal.test.ts` 直接红。

**工作区容量**：每次 run 结束用 `du -sb /workspace` 记录体积（`session.workspace_size`），
超过 **1 GiB** 时下一次提交返回 `413 {reason: 'workspace_full', bytes}`——不删文件，也不让
失败表现为随机的命令错误。

工作区的持久性由 R2 备份承担（`Sandbox.syncUp` / `syncDown`）：跑完拷出、下次提交前拷回，
依赖/缓存目录不拷。容器磁盘仍是临时的，这是平台事实，不是我们的选择。

「跑完拷出」本身也要能丢而复得：`submit` 把 `workspace-sync-pending:<会话 id>` 与
`settle-pending:<operationId>` 写在**同一次多键 put** 里，只有 `syncUp` 给出答案才清除；
被驱逐或拷贝失败时标记留在盘上，`onStart` 排出一个 `workspace-sync:<会话 id>` 任务，在 alarm
里重试（失败记 `session.workspace_sync_failed`）。没有这份标记时，`waitUntil(syncUp)` 一死，
transcript 说成功而文件已经不在了。

代价与边界：容器磁盘**默认临时**——实例睡下后再启动用的是镜像的原始磁盘（见
`docs/DATA_RETENTION.md`），所以"文件跨天还在"目前不成立，与容器粒度无关。

```
AgentSession DO（沙箱外）                    Sandbox DO → Container（沙箱内）
├─ pi 循环 / 工具调度                        ├─ /workspace/（一会话一容器，无子目录）
├─ 模型调用（AI binding → gateway）           ├─ bash（exec / execStream）
├─ 转写（pi_* 表，DO 自带 SQLite）            ├─ read / write / edit（Files API）
├─ SSE 编码（watch）                          └─ 出网（curl / npm install）
└─ 工具执行 ─── RPC ───────────────────────→
   └─ fetch_url（BROWSER binding，不经容器）
```

| 组件                            | 位置       | 依据                                                                            |
| ------------------------------- | ---------- | ------------------------------------------------------------------------------- |
| pi harness、模型调用、SSE、转写 | **沙箱外** | `src/core/agent-runtime/agent-session.ts:45`、`watch()`                         |
| `bash` / `read`/`write`/`edit`  | **沙箱内** | `sandbox-env.ts` 的 `ContainerExecutionEnv`；`sandbox.ts` 的 `Files(container)` |
| `fetch_url`                     | **沙箱外** | 在 `AgentSession` 构造函数里注册，直接调 `BROWSER` binding                      |
| 积分结算                        | **沙箱外** | `settleRun()` → `SELF` service binding → `/api/agent/settle`                    |

**`exec` 已注册，但默认关闭。** 工具在 `tools/exec.ts`（`createExecTool`），由 `AgentSession.submit` 按请求路径的判定安装或移除；判定在 `server/agent/exec-gate.ts`，要求 `agent_exec_enabled` 打开且调用者在 `agent_exec_allowlist`（空 allowlist = 谁都不给，读配置失败按 `false`）。代码跑在独立加载的 Worker（`exec-worker.ts`：`LOADER` 绑定、env 只给 `CTX`、`globalOutbound` 来自 `EGRESS`），不碰会话容器；部署侧说明见 `docs/DEPLOY_AGENT.md` §3d。

**每个文件/命令调用都是一次 RPC**：`AgentSession` 从不碰 `ctx.container`（`sandbox-env.ts` 顶部注释写明），容器只由 `Sandbox` 对象持有；`Sandbox` 把工作根钉在 `/workspace`——一个会话一个容器，所以容器里不需要按会话分子目录。

RPC 的方法集合只在 `sandbox-rpc.ts` 的 `SandboxRpc` 里声明一次（纯类型、无 import）：`Sandbox` 实现它，`sandbox-env.ts`、`agent-session.ts` 和 files 路由 import 同一份，调用方不再自带一个接口再强转。方法不带 `sessionId`——对象自己的名字就是 `<用户 id>:<会话 id>`（`addressing.ts`），容器、工作区与 R2 前缀都由它推导；多传一个 id 只会让两边对"是哪个会话"产生分歧。

三条推论，做改动前值得先知道：

1. **模型看不到容器**。它只看到工具返回的文本；容器里的文件、进程、网络不在上下文里，除非用工具读出来。
2. **`fetch_url` 与 `bash curl` 走两条不同的出口**。前者是 Worker 的网络身份（因此拦了私网地址：`localhost` / `10/8` / `192.168/16` / `169.254/16` / `172.16/12`），后者是容器的网络（`enableInternet: true`）。
3. **转写不在容器里**。容器回收不影响历史；反过来，容器里的文件也不进转写。这就是"移除会话"只标记转写、容器工作区仍留在磁盘上的原因（`docs/DATA_RETENTION.md`）。

**取舍（明确记录）**：网络型工具用平台能力（`BROWSER` binding，keyless、不计容器体积），文件与进程型工具进容器。若要求所有副作用都在容器内，`fetch_url` 需换成容器内的 headless Chromium 或渲染服务，代价是镜像 +300–500 MB、冷启动变慢。

---

## 3. 四层映射（对齐 0.3.0 现状）

| 层                       | 目录                                                                                                                                                       | 内容                                                                                                               | 允许依赖                                                                                        |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| **Entities**             | `src/modules/agent/domain/`                                                                                                                                | `SessionSummary`、`TranscriptEntry`、`StreamFrame`、`ToolCall`、`Usage`；不变量（`queued/placed/done/unanswered`） | 无（纯 TS）                                                                                     |
| **Use Cases**            | 无独立目录：编排在 `src/routes/api/agent/**` + `src/server/agent/**`；落位是 `src/core/agent-runtime/agent-session.ts` 的 gateway 方法                     | `submit`、`abort`、`fork`、`reset`、`list`、`messages`；route 负责鉴权/配额/审计                                   | 只经 `domain` + `ports`；不新增第三套目录                                                       |
| **Interface Adapters**   | `src/server/agent/`（gateway 组合根）、`src/hooks/agent-keys.ts` / `use-agent-*.ts`（Query keys/queries/mutations，扁平单文件）、`src/routes/api/agent/**` | `SessionGateway` 组合根（DO stub）、SSE 帧映射                                                                     | ports + domain + api-client + TanStack + `@/core`（**仅组合根**：注入 DO 命名空间与 `getAuth`） |
| **Frameworks & Drivers** | `src/core/agent-runtime/`、`src/core/{auth,db}`、`src/server.ts`、`exports.cloudflare.ts`                                                                  | TanStack Start/Nitro、better-auth、Drizzle、DO、PiHarness、Sandbox、pi-ai                                          | 任意                                                                                            |

> `src/modules/agent/` 只有 `domain/` + `ports/`；`use-cases/` 与 `domain/types.ts` / `domain/constants.ts` 已在 0.3.0 删除（没有调用方，且重复声明了 `SessionSummary` / `StreamFrame`）。

**模板约束（AGENTS.md）**：

- `src/modules/*` **只能** import `@/core`、`@/config`、`@/lib`、`drizzle-orm` —— 所以 React/Query 相关代码放 `src/hooks/`（扁平单文件），不进 modules；
- 组件不 import `@/modules/*`、`@/core/db` —— 通过 API route + `@/lib/api-client`；
- API route 统一返回 `respData` / `respErr` 信封。

---

## 4. 依赖规则（单向）

```
src/routes/api/agent/**  ·  src/hooks/use-agent-*.ts   (Adapters / Controllers)
              │
              ▼
src/server/agent/**  ──►  src/modules/agent/ports  ◄──  src/core/agent-runtime/**
   (组合根：DO stub)                  ▲           implements      (Frameworks)
              │                       │
              └──────────►  src/modules/agent/domain  ◄──（纯类型，谁都可以 import）
```

**铁律**

1. `domain` 不 import 任何外部包；
2. 没有独立 `use-cases` 层：编排留在 `routes/api/agent/**` + `server/agent/**`，用例实现是 `AgentSession` 的 gateway 方法；不新增第三套目录；
3. `src/hooks/use-agent-*.ts` 不 import `core/agent-runtime`（只经 API route 拿数据）；
4. `core/agent-runtime` 只被 **`src/server/agent/session-gateway.ts`（组合根）** 与 `exports.cloudflare.ts` 引用；组合根允许 import `@/core`，hook/route 不行。

---

## 5. Ports（两个，完整面）

```ts
// src/modules/agent/ports/session-gateway.ts
export type QuotaKind = 'create' | 'submit' | 'watch' | 'abort' | 'delete';

export interface SessionGateway {
  /** 每用户预算桶，在对象里计数；kind 是封闭枚举（adapter 拿它当存储 key） */
  claimQuota(
    kind: QuotaKind,
    intervalMs: number
  ): Promise<{ allowed: boolean; retryAfterSeconds?: number }>;
  list(): Promise<SessionSummary[]>;
  create(): Promise<{ id: string }>;
  fork(from: string): Promise<{ id: string }>;
  /** 归档（不是删除）；忙时返回 false */
  remove(sessionId: string): Promise<boolean>;
  /** 账户级擦除：先删每个会话的 R2 前缀，再清对象存储 */
  purge(): Promise<{ conversations: number } | false>;
  submit(input: {
    sessionId: string;
    text: string;
    operationId: string;
    whenBusy?: 'followUp' | 'steer';
    /** 这次 prompt 已预扣的 credits，结算时减掉 */
    reserved?: number;
    /** 配置为免费（显式 0）时随意图带到结算 */
    freeRun?: boolean;
  }): Promise<{ accepted: boolean; operationId: string }>;
  steer(input: {
    sessionId: string;
    text: string;
    operationId: string;
  }): Promise<{ accepted: boolean }>;
  abort(input: { sessionId: string; operationId?: string }): Promise<boolean>;
  messages(sessionId: string): Promise<TranscriptEntry[]>;
  pending(sessionId: string): Promise<{ operationId: string }[]>;
  reset(sessionId: string, handoff?: string): Promise<void>;
  setModel(
    sessionId: string,
    model: { provider: string; id: string }
  ): Promise<void>;
  /** 客户端流的唯一来源：DO 里已编成 SSE 字节（RPC 只能传字节） */
  watch(sessionId: string): Promise<ReadableStream<Uint8Array>>;
  /** 对象实际在跑哪一版构建（warm object 不随 deploy 换代码） */
  runtime(): Promise<{ version: string }>;
}

// src/modules/agent/ports/settle.ts
export type SettleResult =
  | { ok: true }
  | { ok: false; retryable: boolean; reason: string };

export interface SettlePort {
  /** 从不抛：失败的意图留在盘上，由 drainer 重试 */
  post(intent: SettleIntent): Promise<SettleResult>;
}
```

`SessionGateway` 虽是单实现，但它是**进程内 RPC 边界**的抽象（可单测、可替换），保留。工具执行**没有**自己的 Port：pi 已经定义了 `ExecutionEnv`（`FileSystem & Shell`），容器实现是 `sandbox-env.ts` 的 `ContainerExecutionEnv`，经 `HarnessOptions.env` 注入——再造一个 `ToolRuntime` 只会是重复抽象（`ports/index.ts` 顶部注释）。

`SettlePort.post` 的失败分两种：`retryable: true`（传输、5xx、408/429）由 drainer 退避重试，24 小时后放弃并记 `agent_settle_surrendered`；`retryable: false`（其它 4xx）是终局，第一次就丢弃并记 `agent_settle_refused`。运维侧的重试节奏见 `docs/DEPLOY_AGENT.md` §3b-2。

---

## 6. 模板改造点（6 处，其余不动）

| #   | 文件                                                                                                         | 改什么                                                                                                                                   | 为什么                                                                                                                                                                      |
| --- | ------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `exports.cloudflare.ts`（新增）                                                                              | 具名导出 `AgentSession` / `Sandbox`                                                                                                      | Nitro 只认这个钩子                                                                                                                                                          |
| 2   | `wrangler.example.jsonc`                                                                                     | 加 `durable_objects` / `containers` / `migrations`                                                                                       | `wrangler.jsonc` 被 gitignore，配置必须进 tracked 文件                                                                                                                      |
| 3   | `src/router.tsx` + `src/routes/__root.tsx`                                                                   | router context 带 `queryClient`；`__root` 改 `createRootRouteWithContext`                                                                | 现在只有 Provider，loader 拿不到 client                                                                                                                                     |
| 4   | `package.json`                                                                                               | 加 `@tanstack/react-router-ssr-query`                                                                                                    | `setupRouterSsrQueryIntegration` 来自它（当前未装）                                                                                                                         |
| 5   | `src/hooks/agent-keys.ts`、`use-agent-sessions.ts`、`use-agent-session.ts`、`use-agent-mutations.ts`（新增） | Agent 的取数/变更                                                                                                                        | 对齐模板 `hooks/*` 扁平单文件 + api-client 范式                                                                                                                             |
| 6   | `package.json`                                                                                               | 升 `wrangler >= 4.148`；加 `@cloudflare/sandbox@1.0.3`、`agents@0.28.0`、`@earendil-works/pi-durable@1.1.0`、`@cloudflare/workers-types` | 模板锁 `wrangler@4.98.0`：其 `ContainerApp` 没有 `images` 字段（`additionalProperties:false`），`scheduling_policy` 枚举只有 `default/moon/regional`、没有 `durable_object` |

```ts
// src/router.tsx —— 改造后
import { createRouter } from '@tanstack/react-router';
import { setupRouterSsrQueryIntegration } from '@tanstack/react-router-ssr-query';

import { getQueryClient } from '@/lib/query-client';

import { routeTree } from './routeTree.gen';

export function getRouter() {
  const queryClient = getQueryClient();
  const router = createRouter({
    routeTree,
    context: { queryClient },
    defaultPreload: 'intent',
    defaultPreloadStaleTime: 0, // 交给 Query 的 staleTime，避免双重缓存
    scrollRestoration: true,
    // rewrite / defaultPreload 等其余项**保持模板原样**（模板的 paraglide rewrite 不能删）
  });
  setupRouterSsrQueryIntegration({ router, queryClient });
  return router;
}
```

`__root.tsx`：`createRootRouteWithContext<{ queryClient: QueryClient }>()`，Provider 用 `context.queryClient`（其余 shell 结构不动）。

---

## 7. TanStack 落位

| 关注点    | 规则                                                                               | 落位                                          |
| --------- | ---------------------------------------------------------------------------------- | --------------------------------------------- |
| Query key | 数组 + 工厂 + 层级                                                                 | `src/hooks/agent-keys.ts`                     |
| Query     | `queryOptions` + loader 里 `ensureQueryData`                                       | `src/hooks/use-agent-sessions.ts`             |
| Mutation  | `useMutation` + 精准失效                                                           | `src/hooks/use-agent-mutations.ts`            |
| HTTP      | `apiGet` / `apiPost`，**组件不裸 fetch**                                           | `@/lib/api-client`                            |
| API       | `createFileRoute('/api/agent/...')({ server: { handlers } })` + `respData/respErr` | `src/routes/api/agent/**`                     |
| SSE       | 不能走 server function；API route 返回 streaming Response                          | `src/routes/api/agent/sessions/$id/events.ts` |
| SSR       | `setupRouterSsrQueryIntegration` + per-request client                              | `src/router.tsx` / `@/lib/query-client`       |
| 预加载    | `defaultPreloadStaleTime: 0`                                                       | `src/router.tsx`                              |

```ts
// src/hooks/agent-keys.ts
export const agentKeys = {
  all: ['agent'] as const,
  sessions: () => [...agentKeys.all, 'sessions'] as const,
  detail: (id: string) => [...agentKeys.all, 'session', id] as const,
};
```

**SSE 帧 → Query 缓存（唯一写入口，避免第二份状态）**

```ts
queryClient.setQueryData(agentKeys.detail(id), (prev) =>
  applyFrames(prev, frames)
);
```

`snapshot` 整体替换；`batch` 追加；`end` 只控制连接生命周期，不进缓存。

---

## 8. 鉴权与安全（复用模板能力）

| 项       | 做法                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 身份来源 | **只从会话取**：`getAuth().api.getSession({ headers: request.headers })` → `session.user.id`；**绝不接受客户端传 userId**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 路由门禁 | 已登录区域（`/settings`、`/admin`、`/agent`，含子路径）在 `src/routes/__root.tsx` 的 `beforeLoad` 里过 `src/lib/route-guard.ts` 的 `requireSession`：读当次请求的会话，未登录 302 到 `/sign-in?callbackUrl=…`，公共路径连会话都不读。**这是 UX / 数据加载策略，不是安全边界**——API 路由仍各自校验；会话不跨请求缓存（`getRequest()` 每次请求读一次）。                                                                                                                                                                                                                                                                                                                                                             |
| DO 定位  | `env.SESSION.getByName(userId)`；DO 名不下发前端                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 归属校验 | 列表来自 `sessions.list()`；单会话操作前校验归属，不属于返回 404                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 变更保护 | 非 GET 复用 `checkSessionOrigin`（`src/server/admin/auth.ts` 的模式）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 输入校验 | `text` `.trim()` 后必须非空（**不另设字符/字节上限**）；`operationId` 必填（客户端生成的幂等键）；`sessionId` 就是路径参数；缺字段走 200 信封 `code:-1`，文件路径非法 → 400                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 限流     | `enforceMinIntervalRateLimit`（模板 `@/lib/rate-limit`）：先按 IP，再按 `session.user.id`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| SSE 鉴权 | 同源 cookie（`fetch` + `credentials: 'include'`，不用 `EventSource`），禁跨域                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 错误信封 | 统一 `respData(data, init)` / `respErr(msg, init)`；状态码显式传。**例外**：限流 429 由 `enforceMinIntervalRateLimit` 直接返回 `{error:'too_many_requests', message}` + `Retry-After`，路由 `if (limited) return limited` 原样透传，不套 `respErr`；SSE 的 429 同属非信封响应                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 状态码   | `202` 受理（提交）；`200` 列表/转录/工作区/中止/归档（未登录也走这里：`respErr('Unauthorized')` 是 200 信封，agent 路由不返回 401）；`400` 参数非法（文件路径、`settle` 坏请求；缺 `text`/`operationId` 同样是 200 信封）；`401` 只出现在 admin/API-key 与产品事件路由；`402 {reason:'insufficient_credits', credits}` 余额不足；`404 {reason:'not_found'}` 未知或非本人会话（子会话同答，不泄露存在性）；`410 {reason:'archived'}` 会话已移除；`413 {reason:'workspace_full', bytes/used/limit}` 工作区超限；`429` 限流（非信封：限流器直接返回 `{error:'too_many_requests', message}` + `Retry-After`，路由原样透传）；未预期错误 `500`（**不要用 204**：模板 `api-client` 固定 `res.json()`，空体会被当成错误） |
| Bearer   | **M3 再做**：脚本/CLI 需要 per-user token（复用 `apikey` 表），服务端映射 userId；**不复用** admin `validateAdminKey`，也不设单一 `ACCESS_TOKEN`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| SSE      | 默认同源 cookie（`fetch` + `credentials: 'include'`）；`EventSource` 带不了自定义头，不用                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

---

## 9. SSE 契约（与 DESIGN §8 对齐）

| 帧         | data                                                                         | 客户端行为                                                                                                                                                                                                                                                            |
| ---------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `snapshot` | `{ entries, run, generation, tools, compactions, inbox, agent, usage }`      | 整体替换缓存                                                                                                                                                                                                                                                          |
| `batch`    | `AgentEvent[]`（`message_update` / `tool_execution_*` / `entry_appended` …） | 追加                                                                                                                                                                                                                                                                  |
| `end`      | `{ reason }`                                                                 | `stop` / `session_closed` / `error` / `timeout` 收尾；`rotate` / `host_lost` / `retired`（以及旧服务端可能仍在发的 `lag`）退避重连（0.5 s→8 s）。**`run_end` 是 batch 内事件，不是 end 原因**——它只表示本轮结束，连接继续。帧与原因的完整定义见 `docs/DESIGN.md` §8.2 |

- 组件卸载 / 切会话：`AbortController.abort()`；
- 终止拒绝不重试：SSE 打开被 `401` / `404` / `410` / `429` 拒绝，或 200 信封写着失败（`code !== 0`：`message` 是 `Unauthorized` 的归为未登录，其余归为 `refused`），都是终止状态——客户端只发一次请求，把类型化错误写进视图；缺失或已移除的会话渲染 not-found 卡片并禁用输入框，而不是空对话 + 可用输入框。5xx 与网络错误仍走 8 次有界退避。分类在 `src/modules/agent/domain/stream-failure.ts`，连接策略在 `src/hooks/agent-stream-client.ts`；
- 服务端不再产生 `lag`：原判据数的是 `pull` 速率，而 `pull` 只在消费者取走上一块之后才被调用——它测的是消费者自己的节奏，慢消费者永远触发不了，反而在 1 s 内超过 500 帧的突发（snapshot + 长 batch）时误关。这一侧的积压也不存在：一次 `pull` 只入队一块，队列高水位就是一块，背压直接传回宿主 reader；真正回收连接的是 `ROTATE_MS` / `IDLE_ROTATE_MS`。客户端仍容忍 `lag` 并重连；
- 空闲流不沉默：15 s 一条 `: keepalive` 注释；宿主 5 min 没转发任何字节、或连接到 15 min，都以 `end{reason:"rotate"}` 关闭，客户端重连拿新 snapshot（细节见 `docs/DESIGN.md` §8.3）；
- SSE 打开有 1 s 最小间隔（IP + 用户两级桶）；超出返回 `429 + Retry-After`，UI 提示重试。没有并发条数上限。

---

## 10. 最小代码样例（≤50 行，按文件拆分）

```ts
// ── Port（modules/agent/ports/session-gateway.ts）─────────
export type WhenBusy = 'followUp' | 'steer';
export interface SubmitInput {
  sessionId: string;
  text: string;
  operationId: string;
  whenBusy?: WhenBusy;
}
export interface SessionGateway {
  submit(i: SubmitInput): Promise<{ accepted: boolean; operationId: string }>;
}
```

```ts
// ── 没有 use-case 函数：route 直接调 port ─────────────────
// 鉴权/解析/配额在 route；用例实现是 DO 上的 gateway 方法
// （src/core/agent-runtime/agent-session.ts），不经过模块层函数。
```

```ts
// ── Adapter（server/agent/session-gateway.ts，组合根）─────
import type { Env } from '@/core/agent-runtime/env';
import type { SessionGateway } from '@/modules/agent/ports';

export function sessionGatewayFor(userId: string): SessionGateway {
  const env = (globalThis as { __CF_ENV__?: Env }).__CF_ENV__;
  if (!env?.SESSION) throw new Error('SESSION binding missing');
  const id = env.SESSION.idFromName(userId);
  return env.SESSION.get(id) as unknown as SessionGateway;
}
```

```ts
// ── API Route（routes/api/agent/sessions/$id/prompt.ts）──
import { createFileRoute } from '@tanstack/react-router';
import { sessionGatewayFor } from '@/server/agent/session-gateway';
import { z } from 'zod';

import { getAuth } from '@/core/auth';
import { respData, respErr } from '@/lib/resp';

const Body = z.object({
  text: z.string().trim().min(1),
  operationId: z.string().uuid(),
  whenBusy: z.enum(['followUp', 'steer']).optional(),
});

export const Route = createFileRoute('/api/agent/sessions/$id/prompt')({
  server: {
    handlers: {
      POST: async ({ request, params }) => {
        const session = await getAuth().api.getSession({
          headers: request.headers,
        });
        if (!session?.user) return respErr('Unauthorized', { status: 401 });
        const raw = await request.text();
        if (new TextEncoder().encode(raw).byteLength > 32 * 1024) {
          return respErr('Prompt too large', { status: 413 });
        }
        let body: unknown;
        try {
          body = JSON.parse(raw);
        } catch {
          return respErr('Invalid input', { status: 400 });
        }
        const parsed = Body.safeParse(body);
        if (!parsed.success) return respErr('Invalid input', { status: 400 });
        const gateway = sessionGatewayFor(session.user.id);
        return respData(
          await gateway.submit({ sessionId: params.id, ...parsed.data }),
          { status: 202 }
        );
      },
    },
  },
});
```

> `Env` 来自 `wrangler types` 生成的 `worker-configuration.d.ts`；
> `sessionGatewayFor()` 即 `src/server/agent/session-gateway.ts` 的组合根：bindings 从 `globalThis.__CF_ENV__` 读（`src/server.ts` 已 stash），route 不碰 `idFromName`。
> 读操作与 `abort` 用 `respData(...)` 返回 200 —— **不要用 `respOk()`**（它不带 `data`，客户端拿到 `undefined`），也不要用 204（`api-client` 固定 `res.json()`）。模型没有 `model` / `reset` 路由：换模型与 reset 都发生在对象方法里，不经过 HTTP；两者与 `submit` 一样拒绝已归档会话。

## 11. 反过度设计判定（Musk 五步）

| 步骤       | 判断                                                                                               |
| ---------- | -------------------------------------------------------------------------------------------------- |
| Question   | 四层只用在 `agent` 边界内；模板既有模块一行不重构。                                                |
| Delete     | 删掉：第二份客户端状态（SSE 只写 Query 缓存）、Repository 包 DO、事件总线、VFS 降级、两个 Worker。 |
| Simplify   | 两个 Port、各一个实现；`StreamFrame` 直接就是 DTO，不做双向 mapper。                               |
| Accelerate | 先 M1（SSE）再 M2（工具）；鉴权复用模板 session + 限流。                                           |
| Automate   | 只自动化：`pnpm build` 类型检查 + SSE 帧契约测试；不搭 e2e 平台。                                  |

**不做**：微服务、CQRS、通用 Repository、插件化工具系统、新鉴权框架、把 `modules/agent` 拆成独立包、再引入 server function 作为第三套传输。

---

## 12. 目录（只列新增/改造）

```
（仓库根）
├── exports.cloudflare.ts                 # 新增：DO 具名导出
├── sandbox/Dockerfile                    # 新增：沙箱镜像（alpine + sandbox-shim），与应用镜像分开
├── wrangler.example.jsonc                # 改造：DO / containers / migrations
├── src/
│   ├── core/agent-runtime/
│   │   ├── agent-session.ts              # DO + PiHarness（Frameworks 层）
│   │   ├── sandbox.ts                    # DO + Container
│   │   ├── sandbox-env.ts                # ContainerExecutionEnv：pi 的 ExecutionEnv 实现
│   │   ├── sandbox-rpc.ts                # Sandbox 的 RPC 契约（SandboxRpc：纯类型、无 import）
│   │   ├── settle-drainer.ts / settle-port.ts
│   │   ├── removal.ts / workspace-backup.ts
│   │   ├── exec-worker.ts / egress.ts    # exec 的隔离子 Worker（工具已注册、默认关闭）与共享出网策略
│   │   └── tools/{exec,fetch-url,read-image,subagent}.ts   # 工具注册；pi 内置四个都没声明 replay → 默认 unsafe
│   ├── modules/agent/                    # 无 use-cases/：编排在 routes + AgentSession 方法（见 §3）
│   │   ├── domain/{session,frames,settlement,subagent,title,exec,errors,limits}.ts
│   │   └── ports/{session-gateway,settle}.ts
│   ├── server/agent/
│   │   ├── session-gateway.ts            # SessionGateway 的组合根（DO stub）
│   │   └── billing.ts / limits.ts / telemetry.ts
│   ├── hooks/agent-keys.ts + use-agent-{sessions,session,mutations}.ts
│   └── routes/
│       ├── agent/$id.tsx                 # 会话页（复用 AppLayout）
│       └── api/agent/sessions/$id/{index,abort,messages,events,files}.ts
```

---

## 13. 里程碑

1. **M0（已完成）**：模板 + 保留上游历史的 `dev` 分支、`docs/`、`pnpm install`；
2. **M1**：`exports.cloudflare.ts` + `agent-runtime/agent-session.ts`（PiHarness + `session.events()`）+ SSE route + `src/hooks/use-agent-*.ts`；
3. **M2**：`agent-runtime/sandbox-env.ts`（pi 的 `ExecutionEnv` 实现）+ `agent-runtime/tools/`（`fetch-url` / `read-image`）；
4. **M3**：限流 / 审计 / 会话列表页 / `_app` 布局。

## 14. 与 DESIGN.md 的边界

- `docs/DESIGN.md`：协议、状态机、容器、17 条验收、26 条验证账本；
- 本文：分层、目录、Ports、TanStack 落位、鉴权、SSE 契约；
- 冲突：**运行时事实以 DESIGN 为准，分层与落位以本文为准**。

---

## 15. 已关闭的架构决策（2026-11-01）

图底部曾挂四张"待定"卡片。它们不再是待办：每一条都已判定，记录在此，卡片已从
`架构演进` 场景移除。判定依据是 HEAD `2eaab91`。

**① Workspace DO —— 不采用。**
`@cloudflare/computer@0.8.0` 确实存在（`Workspace` + `createPiTools` 可用），曾在 0.4 的
phase 1/2 实现并部署到 dev；但它的文件系统与 `exec` 后端依赖的 `ContainerBackend` /
`push`/`pull` / `computerd` 在包 README 里全部标为 Experimental，而 0.3.0 的生产从未对任何
账号开启 Computer。为了一个没有用户需求、且底座实验性的第二套文件真源，留着它只会让
"文件在哪"有两个答案，因此整体回退（`2eaab91`），`ConversationWorkspace` 类由迁移 `v3`
的 `deleted_classes` 删除。**文件真源仍是容器 + R2。**

**② exec —— 已上线，白名单默认关是刻意设计，不是待办。**
`exec` 跑在独立加载的 Dynamic Worker 里，`globalOutbound` 只指向 `ctx.exports.ExecEgressGateway`，
2 s CPU 硬杀（默认，调用方最多可设到 10 s，且预算进 loader id 与缓存键）、32 个子请求上限、
30 s 墙钟截止（只等待不计算的程序靠它结束）。默认关 + `agent_exec_allowlist` 空名单即拒绝，
是因为它执行的是模型写的代码；开放给某个账号是运维动作（改 `config` 两行），不是代码里程碑。

**③ subagent —— 已发布。**
深度 1、并发 2、120 s、答案截断 8 000 字符；子会话复用父容器，结算按子树计。

**④ 容器可选 —— 不做。**
它是 ① 的下游：只有文件离开容器，容器才可能变成可选。① 已关闭，④ 随之关闭；
`/workspace` 继续 `requireContainer()`，这与"每顶层会话一个 Sandbox、子会话复用父"的不变量一致。

### 15.1 已否的备选：pi 自托管（容器内 `pi --mode rpc`）

曾有一张图叫「pi 自托管架构（容器内 RPC）：状态在磁盘，DO 只做控制面」，2026-11-01 连同
`pi-durable · archive` 集合一起删除。它的主张是：让 pi 进程跑在容器里、通过 `--mode rpc`
被 DO 调用，会话状态落在容器磁盘，`AgentSession` 只做控制面。**没有采用**，理由按重要性排：

1. **容器不是耐用真源。** 容器会按空闲超时被销毁，磁盘随之丢失；把"会话真源"放在会被回收的
   介质上，等于把 durability 建立在一个 explicitly non-durable 的对象上。现在的做法是
   `AgentSession` DO 持有 `pi_*` 表（SQLite，驱逐后唤醒仍在），容器只是可重建的工作区。
2. **每次状态读写都变成一次 RPC。** harness 的每一步都要读/写 transcript、`settleWhenDone`
   要写 intent、subagent 要读子树——在容器内方案里这些全部跨进程，且任何一次容器重启都会
   打断正在进行的 run；现在这些是同一个 DO 内的本地调用与一次 SQLite 事务。
3. **结算与快照会依赖容器存活。** 结算必须能在容器已经死掉之后完成（现在 `settle-pending:`
   - Lifecycle job 就是为此），容器内方案里"扣费"和"进程活着"被绑在一起。
4. **它并不比现在更隔离。** 模型代码的隔离已经由 `exec` 的 Dynamic Worker 提供（无绑定、
   无密钥、出网经网关、2 s CPU），容器内再套一层 RPC 只是把复杂度搬了个位置。

保留这条的理由：如果将来真的需要"用一个常驻进程替换 harness 实现"（例如换成别的 agent
运行时，且它只提供命令行接口），那么这条路是可以重开的——前置条件是容器磁盘不再是唯一
状态载体，或者平台提供可挂载的持久卷。

### 15.2 可靠性账本已结清（图上的 ⓪ 卡已移除）

`docs/REVIEW_100.md` 记录的那一轮 100 轮评审：**270 findings / 16 簇 / 7 个 P0**，16 簇状态
全部为 `fixed`。2026-11-01 复核时抽查了四条最贵的（账本键含租户、CI 跑钱路径、`/files`
的属主与配额、SSE 的 15 min / 5 min 轮换），都在 HEAD 上成立；其余簇各自由
`tests/workers/{settlement,removal,restore}.test.ts`、`tests/{payment-idempotency,credits-guards,refund}.test.ts`
与 `pnpm test:money` 挡住。

所以 `架构演进` 场景里那张 "⓪ 可靠性 16 簇 / 7 个 P0（270 findings）" 的计分卡已删除：
它描述的是"一轮评审的战果"，不是"现存的问题"，留在图上会让读者以为还有未修的 P0。

不再把它当成"没有 bug"的证明：同一天后续的十视角评审又发现 7 个必须修 + 7 个 NOTE
（`4f5fad4`、`d5765df`），那是账本之外的新发现。账本只说明它自己那 16 簇已关闭。
