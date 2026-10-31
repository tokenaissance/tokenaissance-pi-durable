# pi-durable agent 设计文档（tokenaissance-pi-durable）

> 状态：设计定稿（实现前）
> 宿主：`@earendil-works/pi-durable@1.1.0` + `agents@0.28.0`（`PiHarness`）
> 本文替代此前所有"本方案自建存储"的设想。凡标注 **【源码已验证】** 的结论，来自读取上述两个包的 `dist`。

---

## 1. 定位

一个跑在 Cloudflare 上的 pi agent：一个用户一个 Durable Object，会话存在同一块 SQLite 里，工具执行在 Sandbox 容器里，模型访问走 `pi-ai`。

**我负责的只有三块**（其余由宿主提供）：

| 模块          | 职责                                                           | 不做什么           |
| ------------- | -------------------------------------------------------------- | ------------------ |
| M1 SSE 适配层 | 把 `AgentEventStream` 变成 `text/event-stream`，处理重连与背压 | 不存事件           |
| M2 工具扩展   | `defineTool` 注册 sandbox 工具（bash/read/write/edit）         | 不存工作区状态     |
| M3 接入层     | 鉴权、路由、配额、审计                                         | 不碰 SQL，不调模型 |

---

## 2. 名词（与宿主对齐）

| 词         | 含义                                                                                     |
| ---------- | ---------------------------------------------------------------------------------------- |
| Session    | 用户可见的会话；宿主里是一条 conversation（根会话 id 为 `"1"`）                          |
| Entry      | 不可变转录条目：`pi.user` / `pi.assistant` / `pi.tool-result` / `pi.system` / `pi.reset` |
| Task       | 持久状态机：`pi.generation`、`pi.tool`、compaction                                       |
| Document   | 结构化状态：`pi.agent`、`pi.live`、`pi.inbox`、`pi.usage`、`pi.provider`                 |
| Submission | 一次提交，带 `operationId`（幂等）                                                       |
| Run / Turn | 一轮输入到最终回答 / 一次模型响应及其工具                                                |

---

## 3. 拓扑

```
Browser ──HTTPS+SSE──► Worker ──idFromName(userId)──► DO: AgentSession (PiHarness, SQLite)
                                                        │
                        ┌───────────────────────────────┼──────────────────────────┐
                        ▼                               ▼                          ▼
                  M1 SSE 适配层                   M2 sandbox 工具              pi-ai → provider
                  (AgentEventStream)              (@cloudflare/sandbox)
```

- **1 用户 = 1 DO**（`idFromName(userId)`）。会话是 DO 里的 conversation；不再需要 Registry DO。
- DO 对外不可达，只能经 Worker；DO id 不下发客户端。
- 容器：1 会话 1 个容器，工作根就是容器的 `/workspace`（不按会话分目录）。

---

## 4. 宿主：PiHarness

### 4.1 `PiHarness` 是什么

一句话：**它是 pi-durable 的 Durable Object 适配器**——把 pi 的持久任务调度器接进 DO 生命周期，让"某个任务到点该跑了"变成"alarm 把对象叫醒"。它来自 `agents` 包（`packages/agents/src/harness/pi/harness.ts`），不属于 pi 仓库。

```
你的 Worker / DO 代码
      │
      ▼
agents · PiHarness          ← 会话句柄、提交、事件流、wake job
      │
      ▼
pi-durable · Harness         ← entries / tasks / documents / 调度器（不认识 alarm）
      │
      ▼
pi-ai                        ← 模型访问、流式、tool schema
```

**它做什么**

| 能力       | 行为                                                                                                                                                        |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 会话       | `sessions.get / create / fork / list`；一个 DO 里可放多个会话（表加 `pi_` 前缀）                                                                            |
| 提交与读取 | `submit / steer / prompt / wait / abort / messages / pending`（语义见 §11.1）                                                                               |
| 事件       | `session.events()` → `AgentEventStream`：一个 `snapshot` + 每 commit 一批                                                                                   |
| **唤醒**   | 每会话一个 `wake` job：`onStart()` 用 `pi.inspect()` 找出有任务的会话逐个唤醒；`onJob()` 处理 `wake`；对象被驱逐后 job 仍到期 → alarm 重启 → pi 自己 resume |

三个常量（`harness.ts:49-63`）：

| 常量                 | 值    | 含义                                          |
| -------------------- | ----- | --------------------------------------------- |
| `SLEEP_THRESHOLD_MS` | 60s   | 更长的等待交给 alarm，不用内存 timer          |
| `WAIT_BUDGET_MS`     | 10min | 单次 alarm 最多等 10 分钟（alarm 墙钟 15min） |
| `HEARTBEAT_MS`       | 30s   | 等待中检查后台任务；驱逐后 job 仍到期         |

**它不做什么**：客户端传输（SSE/WS 是宿主自己的胶水，源码注释原话 “client (sockets, SSE, RPC) is the host's glue, built on `session.events()`”）、鉴权与路由、模型配置。

```ts
export class AgentSession extends DurableObject<Env> {
  readonly harness = new PiHarness({
    harness: ({ storage, context }) =>
      Harness.open(storage, { models, registry }, context),
    defaults: { model: ourDefaultModel },
  });
  // 普通 DO 没有 this.lifecycle；这是宿主 fixture 的写法
  readonly lifecycle = Lifecycle.install(this).use(this.harness);

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
  }

  prompt(
    sid: string,
    text: string,
    operationId: string,
    whenBusy?: 'followUp' | 'steer'
  ) {
    // submit(input: UserInput, options)：UserInput 是 string 或 content 数组，不是 draft
    return this.harness.submit(text, { session: sid, operationId, whenBusy });
  }
  events(sid: string) {
    return this.harness.session(sid).events();
  }
}
```

**风险**：`@beta`，注释写明 "The API may change between releases"。升级时必须和 `pi-durable` 一起验：**数据格式在 pi-durable，唤醒语义在 PiHarness**。

### 4.2 API 面（我方只依赖这些）

| 能力     | API                                                 | 说明                                       |
| -------- | --------------------------------------------------- | ------------------------------------------ |
| 提交     | `submit(input, {session, operationId, whenBusy})`   | 立刻返回 `PiReceipt{accepted}`，模型后台跑 |
| 插话     | `steer(input)` / `whenBusy:"followUp"`              | 运行中排队，或 join 当前轮                 |
| 等待     | `wait(operationId, {signal})`                       | 只等结果，不占连接                         |
| 中止     | `abort(operationId?)`                               | 无 id 时中止整个会话                       |
| 读取     | `messages()` / `pending()`                          | 当前转录（reset 之后）/ 未结算提交         |
| 事件     | `events(ctx)` → `AgentEventStream`                  | `snapshot` + 每 commit 一批                |
| 会话     | `sessions.list() / create() / fork(from) / get(id)` | **【源码已验证】** 列表、创建、分叉都有    |
| 会话操作 | `reset(handoff)` / `setModel(model)` / `busy()`     | 新上下文 / 换模型 / 是否忙                 |
| 逃生门   | `pi()` → `Harness`                                  | 接口没覆盖的用底层                         |

**【源码已验证】** `PiHarness` 是 Agents SDK 的 `LifecycleCapability`：`onStart()` 用 `pi.inspect()` 找出有任务的会话逐个唤醒，`onJob()` 处理 `job.fn === "wake"`。

---

## 5. 存储

### 5.1 宿主表（`pi_` 前缀，自动加）

| 表                                 | 内容                                              |
| ---------------------------------- | ------------------------------------------------- |
| `entries`                          | 转录；带 `head`（DAG）与 `commit_seq`（原子多写） |
| `tasks`                            | 任务与状态机 checkpoint                           |
| `submissions`                      | `request_id` 幂等 + 状态                          |
| `documents` / `document_revisions` | 结构化文档与 revision 历史                        |
| `durable_metadata` / `record_ids`  | id/seq 分配                                       |
| `conversations`                    | 会话记录（fork 归属）                             |
| `durable_schema`                   | 迁移记账（前缀后是 `pi_durable_schema`）          |

前缀机制 **【源码已验证】**：`openPiSessionStore` 默认 `pi_`，重写表名与索引名，禁止 `_cf_` 开头。

### 5.2 我的表

**没有。** 事件流、用量、会话列表都由宿主提供。唯一的可选项是 `m_files`（工作区索引缓存）——默认**不做**：容器是真源，索引用不上还会过期。

---

## 6. 生命周期与状态机

### 6.1 任务状态（5 态）

```
pending ──► running ──► waiting ──► running ──► completing ──► terminal
                │            ▲                                    ▲
                └── retry ───┘                                    │
                └──── failed / aborted ──────────────────────────┘
```

- `waiting` 表示等子任务（tool / compaction），`on:[childId]` + `policy:"allSettled"`。
- 所有迁移由 Session 线上的单回调串行决定并写入；handler 在线外执行。

### 6.2 generation 相位

```
prepare ──(threshold=blocking / overflow)──► waiting(on:[compaction 子任务])
   │
   └─► request(checkpoint: attempt, model, cutoff)
         │   └─ 响应结束时在 request 内部调用 classify()（不是独立相位）
         ├─ retry：sleep(until) → attempt+1 → prepare
         ├─ poll ：延迟轮询（deferred）
         ├─ 有 toolCalls ──► tools（waiting, 逐个启动并等待）
         │                     └─ 工具全终态 → handoff 给【新的 generation 任务】→ prepare
         └─ 无 toolCalls ──► answer() → endRun → terminal
```

要点（均已核对 `harness/generation.js`）：

- 相位只有 `prepare / request / tools / retry / poll`；`classify` 是 `request` 末尾的函数，不是相位。
- **`cutoff`** 固定本轮模型可见的最后一条 entry，后续写入不改变本轮上下文。
- **compaction 是子任务**（`waiting` + `on:[child]`），不是主循环里的函数调用。
- 工具轮结束不是"同任务回环"，而是 `createGeneration()` 建**新任务**接管 run。

### 6.3 谁驱动续跑

**alarm**，由 `PiHarness` 的 `wake` job 完成 **【源码已验证】**：

| 常量                 | 值    | 含义                                          |
| -------------------- | ----- | --------------------------------------------- |
| `SLEEP_THRESHOLD_MS` | 60s   | 更长的等待交给 alarm，不用内存 timer          |
| `WAIT_BUDGET_MS`     | 10min | 单次 alarm 最多等 10 分钟（alarm 墙钟 15min） |
| `HEARTBEAT_MS`       | 30s   | 等待中重新检查后台任务；驱逐后 job 仍到期     |

**我方不实现 run 表、不自己 setAlarm。**

---

## 7. 失败与恢复矩阵

| 时刻                       | 已持久化                                                                                 | 行为                                                                                                 | 用户可见 |
| -------------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | -------- |
| 提交（**忙**，入队）       | 只有 submission（`queued`）+ 一条 `pi.inbox`                                             | alarm 唤醒 → 放置（`placed`）→ 写 `pi.user` → 开跑                                                   | 延迟     |
| 提交（**空闲**）           | 同一次事务：`placed` + `pi.user` + `startRun`                                            | 立刻开跑，不需要等 alarm 放置                                                                        | 无       |
| 流式中                     | submission + `pi.user` + `pi.live.generation.message`（按 `partialIntervalMs` 节流落库） | 重连拿 snapshot（含 partial 与 retry 退避）                                                          | 文本续上 |
| assistant 已提交、工具未跑 | `pi.assistant(toolCalls)`                                                                | 重新调度 `pi.tool`                                                                                   | 无感     |
| 工具执行中                 | `{phase:"execute", arguments, replay}`                                                   | **两个都 safe 才重跑**，否则 failed："was interrupted and may have partially run" **【源码已验证】** | 工具标红 |
| 工具结果已提交             | `pi.tool-result`                                                                         | 直接下一轮                                                                                           | 无感     |
| SSE 断线                   | 全部                                                                                     | `events()` 新 snapshot 重置                                                                          | 补齐     |
| 事件溢出                   | —                                                                                        | 未送达批次被一个 snapshot 替换 **【源码已验证】**                                                    | 整体重绘 |

**工具契约**：默认就是 `unsafe`（`tool.replay ?? "unsafe"`）；**只有存储意图与当前注册都为 `safe` 才会重跑**。我方注册时的取值见 §9.1。任何工具都必须能接受"被标记为中断"而不是"重放"。

---

## 8. M1：SSE 适配层

### 8.1 端点

```
GET /api/agent/sessions/:sid/events
Cookie: <better-auth 会话>            # 默认；同源 fetch + credentials:'include'
# 脚本/CLI 的 Bearer 留到 M3（需 per-user token，复用 apikey；不复用 admin key）
Accept: text/event-stream
```

### 8.2 帧格式（与宿主事件一一对应）

| SSE event  | data                                                                      | 来源                                                                                                                                                                                      |
| ---------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `snapshot` | `{entries, run, generation, tools, compactions, inbox, agent, usage}`     | `AgentEventStream.snapshot`                                                                                                                                                               |
| `batch`    | `AgentEvent[]`（`message_update`、`tool_execution_*`、`entry_appended`…） | `start(listener)`                                                                                                                                                                         |
| `end`      | `{reason}`                                                                | 宿主：`stopped`/`cancelled` → `stop`、`session_closed`、`retired`、`listener_error` → `error`；路线层：`rotate`、`lag`、`host_lost`（**`run_end` 不是 end 原因**，它是 `batch` 里的事件） |

客户端规则：收到 `snapshot` **丢弃并重建**本地视图；`batch` 增量追加；`end` 只控制连接——`stop` / `session_closed` / `error` / `timeout` 收尾，`rotate` / `lag` / `host_lost` / `retired` 退避重连（0.5 s→8 s）。

### 8.3 实现约束

- 一个 `ReadableStream`，`start()` 里挂 listener；`cancel()` 调 `stream.stop()`。
- 15 分钟轮换（**我方策略**）：到点发自定义 `end{reason:"rotate"}`，客户端重连。
- 空闲保活（**我方策略**）：15 秒发一条 SSE 注释 `: keepalive`；宿主 5 分钟没有转发任何字节则以 `end{reason:"rotate"}` 关闭，让客户端重连拿新 snapshot。
- 宿主管道断了（驱逐 / 部署）而没转发宿主自己的 `end` 时，路线层补 `end{reason:"host_lost"}`；客户端的重连原因是 `rotate / lag / host_lost / retired`，其余收尾。
- 宿主侧 `WatchEnd.reason` 只有 `stopped | cancelled | session_closed | retired | listener_error`；`run_end` 是流里的**事件**，不是 end 原因。
- SSE 打开有 1 秒最小间隔（IP + 用户两级桶），超出返回 `429` + `Retry-After`；并发条数不设上限。
- 背压：listener 里只做 `enqueue`，不做 JSON 之外的加工；1 秒内超过 500 个分块即判消费者没在排空，发 `end{reason:"lag"}` 让客户端重连拿 snapshot。
- **不落库**：SSE 层无状态，进程没了就靠 snapshot 重建。

### 8.4 重连协议

客户端不保存游标：重连就是一个新的 `GET`，每次 attach 都收到新的 `snapshot`，`snapshot` 整体替换本地视图，所以不需要按 entry 去重。

---

## 9. M2：sandbox 工具

### 9.1 注册

```ts
defineTool({
  name: "bash",
  description: "Run a shell command in the session workspace",
  parameters: Type.Object({ command: Type.String(), timeoutSec: Type.Optional(Type.Number()) }),
  replay: "unsafe",          // 有副作用，中断后不重放
  execute: async ({ command, timeoutSec }, api, ctx) => { ... }
})
```

`replay` 取值（**我方注册时**；pi 内置工具一个都没声明，所以默认全 `unsafe`）：

| 工具    | replay       | 理由                                                          |
| ------- | ------------ | ------------------------------------------------------------- |
| `read`  | `safe`       | 纯读，重跑无副作用                                            |
| `write` | `safe`       | 整文件覆盖，天然幂等                                          |
| `edit`  | **`unsafe`** | 补丁语义：重跑时 old 文本已不存在，会误报失败（比"重放"更糟） |
| `bash`  | `unsafe`     | 任意副作用                                                    |

`ToolRegistration` 的三个字段直接决定工具行为（`packages/durable/src/harness/types.ts:212-235`）：

| 字段            | 默认           | 用在本项目                                                    |
| --------------- | -------------- | ------------------------------------------------------------- |
| `replay`        | **`"unsafe"`** | 显式写：read/write=safe，bash/edit=unsafe（理由见下）         |
| `outputLimits`  | 50KB / 2000 行 | bash 用 `{ maxLines: 400, retain: "tail" }`（模型更关心末尾） |
| `executionMode` | 跟随全局       | bash 用 `"sequential"`（避免同一工作区并发写）                |

### 9.2 执行语义

| 项       | 约定                                                                                                                                                                                                                                                                                                                    |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 工作目录 | `/workspace`（容器内，一会话一容器）                                                                                                                                                                                                                                                                                    |
| 超时     | 默认 30s；`container.exec()` 没有 timeout 参数，但接受 **`signal: AbortSignal`**。**官方示例对 `exec` 明确不用 `AbortSignal.timeout()`**（命令退出后 timer 仍会触发，对已退出进程发信号会打 runtime error；同一仓库另有把它用于等待 dev server 的用法）→ 自建 `AbortController` + `clearTimeout`；兜底 `process.kill()` |
| 输出     | stdout+stderr 合并；默认 `50KB / 2000 行`（宿主 `DEFAULT_MAX_BYTES` / `DEFAULT_MAX_LINES`），超出截断并标注                                                                                                                                                                                                             |
| 退出码   | 非 0 不算异常，`{ok:false, exitCode}` 交给模型判断                                                                                                                                                                                                                                                                      |
| 文件 API | `readFile(path) → Response`（**无 Range/无自定义头**，需要自己切片）；`writeFile` 接受 `ReadableStream`，**非原子**且父目录必须存在；`stat.size` 是 `bigint`                                                                                                                                                            |
| 容器缺失 | 返回可读错误，不静默降级到 VFS（避免"看起来成功"）                                                                                                                                                                                                                                                                      |

### 9.3 容器生命周期（按 `@cloudflare/sandbox@1.0.3` 源码校正）

1.x **不再有 `getSandbox()` 和 `sleepAfter`**（0.x 才有的 API）。现在是"你自己写一个 DO，在其中启容器"：

```jsonc
// wrangler.jsonc
"durable_objects": { "bindings": [
  { "name": "SESSION", "class_name": "AgentSession" },
  { "name": "SANDBOX", "class_name": "Sandbox" }
] },
"containers": [{
  "class_name": "Sandbox",
  "scheduling_policy": "durable_object",
  "images": { "sandbox": { "dockerfile": "./sandbox/Dockerfile" } }
}]
```

```ts
export class Sandbox extends DurableObject<Env> {
  async exec(sessionId: string, argv: string[]) {
    const container = this.ctx.container;
    if (!container) throw new Error('container binding missing');
    if (!container.running) {
      container.start({
        image: container.images.sandbox,
        instance: 'lite',
        // 编码 agent 需要出网（npm install / curl / API），实际代码传 `true`
        // （`sandbox.ts` 的 `container()`，取舍写在那里）。
        enableInternet: true,
      });
      await container.setInactivityTimeout(10 * 60 * 1000);
    }
    const files = new Files(container); // readFile(→Response) / writeFile / stat / mkdir / remove
    // 一会话一容器：`workspaceDir()` 返回 `/workspace`，没有 `<sessionId>` 子目录。
    const proc = await container.exec(argv, { cwd: '/workspace' });
    const { exitCode, stdout } = await proc.output();
    return { exitCode, stdout: new TextDecoder().decode(stdout) };
  }
}
// Worker: env.SANDBOX.getByName(`${userId}:${sessionId}`).exec(sessionId, argv)
```

- 生命周期：`this.ctx.container` 提供 `start / destroy / snapshotContainer / setInactivityTimeout`。**inactivity 是每个 DO 实例自己设的**（`setInactivityTimeout(ms)`，不继承）；官方示例用 `10 * 60 * 1000`。
- **任意基础镜像都可以**，但必须把 `sandbox-shim` 从 donor 镜像拷进来（官方 Dockerfile 原文；示例里写 `1.0.2` 是上游滞后，规则是 **tag = 安装的 SDK 版本**，本项目为 `1.0.3`）：

```dockerfile
ARG SANDBOX_TOOLS_IMAGE=docker.io/cloudflare/sandbox:1.0.3
FROM ${SANDBOX_TOOLS_IMAGE} AS sandbox-tools
FROM alpine:3.24
COPY --from=sandbox-tools /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim
RUN mkdir -p /workspace
CMD ["sleep", "infinity"]
```

- 冷启动实测（本地 Docker + `examples/minimal`，2026-10-25）：**首次（含镜像构建/拉取）6.8s**；镜像已缓存时 `destroy()` 后重启 **0.41s**；温启动 **0.09s**。→ `warming` 事件只在「镜像未预热」时需要。
- 工作区持久化：`DirectoryBackup` 需要 `container` + **WorkerEntrypoint 网关** + R2 绑定；网关**必须从 Worker 导出**（`export { DirectoryBackupGateway } from "@cloudflare/sandbox"`）后经 `ctx.exports.DirectoryBackupGateway` 传入。构造：`new DirectoryBackup(container, ctx.exports.DirectoryBackupGateway, { binding: "BACKUPS", prefix: "backups/" })`；`prefix` 非空时**必须以 `/` 结尾**（空串允许）；**每个容器同时只能跑一个 backup/restore**。
- 实测（本地 R2）：`backup({dir:"/workspace/data"})` → `272B, tar+zstd/1, sha256`；`container.destroy()` 后 `restore(id)` **0.45s** 完成，`cat` 内容一致 → **可跨容器恢复**成立。

---

### 9.4 工具实现的坑（按 `@cloudflare/sandbox@1.0.3` 源码核对）

1. **`Files` 不做路径沙箱**：只校验非空 / 无 NUL，且**相对路径必须配绝对 `cwd`**；symlink 交给 Linux。→ M2 必须自己把根钉在 `/workspace`，并处理 `..` 与 symlink 逃逸。
2. **`readFile` 没有 offset/limit**：返回 `Response`（200，无 content-type/length/etag），body 是 8 KiB 裸字节流。→ `read` 工具的 offset/limit 自己做流式切片；`ENOENT` 用 `SandboxFileError.is(e) && e.code === "ENOENT"`（跨 DO RPC 会丢原型，别用 `instanceof`）。
3. **`writeFile` 非原子**：先 create/truncate 再消费流；`rename` 跨文件系统 `EXDEV` 不 fallback。→ `edit` 只能在**同目录** temp + rename。
4. **`exec` 在启动时就 resolve**（返回 `ExecProcess`）：`stdout/stderr` 是流，`exitCode` 是 Promise，`output()` 是一次性聚合。**流式与 `output()` 二选一，不要混**（混用行为源码未定义）。`kill()` 是同步 `void`，对已退出进程调用会打错误日志 → kill 前先看 `exitCode`。
5. **快照 ≠ 备份**：`snapshotContainer()` 需容器 running，`start({containerSnapshot})` 与 `image` 互斥，**API 没有删除快照的方法**；`DirectoryBackup` 是可校验（sha256）、可跨镜像、可 exclude 的 R2 归档，但需要导出的 WorkerEntrypoint + R2 绑定 + `prefix` 以 `/` 结尾 + `nodejs_compat`，且**每个容器同时只能跑一个 backup/restore**。
6. **inactivity 是 per-DO-instance 的毫秒值**：`start()` 之后设；容器已在跑时要在构造函数里补设。**跑着的进程不保证保活容器**（源码未找到明确依据）→ 长任务（如构建）按“可能需要显式保活”设计（定期 `exec` 或延长 timeout）。

## 10. M3：接入层

| 项       | 约定                                                                                                                                                                                                                                                |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 鉴权     | **better-auth 会话 cookie（同源）**；脚本/CLI 的 Bearer 留到 M3（需 per-user token，复用 `apikey` 表，**不复用** admin `validateAdminKey`，也不设单一 `ACCESS_TOKEN`）                                                                              |
| 身份     | cookie → `session.user.id`；DO 名 = `idFromName(userId)`；**DO id 不下发**                                                                                                                                                                          |
| 会话归属 | `sessions.list()` 校验 `sid` 属于该用户，否则 404（不泄露存在性）                                                                                                                                                                                   |
| 幂等     | 客户端生成 `operationId`（UUIDv7），重试复用                                                                                                                                                                                                        |
| 限流     | API route 用模板 `enforceMinIntervalRateLimit`（先 IP、再 `session.user.id`），429 体是 `{error,message}`；SSE 打开的最小间隔 1 秒由 DO 限，超出 `429 + Retry-After`                                                                                |
| CORS     | 仅同源；SSE 用 `fetch` + `credentials: 'include'`（**不用 EventSource**，它带不了自定义头）                                                                                                                                                         |
| 审计     | 每次 submit / abort / 建会话 / 删会话写一行 `user_event`（D1，append-only，见 `src/config/events.ts`；abort 记 `agent_run_aborted`，详情带 `sessionId` 与 `aborted`）。Workers Logs 里另有一份运行日志（`scope=agent`），那是诊断用的，不是审计记录 |

---

## 11. API

| 方法 & 路径                              | 语义                                                                 | 返回                          |
| ---------------------------------------- | -------------------------------------------------------------------- | ----------------------------- |
| `GET /api/agent/sessions`                | 列表                                                                 | `PiSessionInfo[]`             |
| `POST /api/agent/sessions`               | 新建                                                                 | `{id}`                        |
| `POST /api/agent/sessions/:sid/messages` | `{text, operationId, whenBusy?: "followUp" \| "steer"}` 提交         | `202 {accepted, operationId}` |
| `GET /api/agent/sessions/:sid/messages`  | 转录                                                                 | `EntryRecord[]`               |
| `POST /api/agent/sessions/:sid/abort`    | `{operationId?}`；带 id 时若已 placed 会升级为整会话中止（见 11.1）  | `{aborted:boolean}`           |
| `GET /api/agent/sessions/:sid/events`    | SSE                                                                  | `text/event-stream`           |
| `GET /api/agent/sessions/:sid/files`     | `?dir=` 列目录；`?path=` 读文件（`&download=1` 强制附件）            | JSON listing / 文件字节       |
| `PUT /api/agent/sessions/:sid/files`     | `?path=`，请求体写入（按会话配额校验）                               | `{path, size, used, limit}`   |
| `DELETE /api/agent/sessions/:sid`        | 归档：从列表移除、删 R2 前缀、dispose 容器（见 `DATA_RETENTION.md`） | `{removed:boolean}`           |

> 宿主 `PiReceipt` 是 `{operationId, session, accepted}`（`agents/pi/types.ts:34-39`）；HTTP 层只透出 `{accepted, operationId}`——`session` 已在 URL 里，不必回传。

> 不用 `204`：模板 `api-client` 固定 `res.json()`，空体会被当成错误（见 `ARCHITECTURE.md` §8）。

### 11.1 语义细节（按 `pi@v1.1.0` + `agents@0.28.0` 源码核对）

| 操作                 | 真实语义                                                                                                                                                             |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `submit`             | **空闲**：同一次提交写 `placed` + `pi.user` + `startRun`；**忙**：只写 `queued` + 一条 `pi.inbox` item。`pi.user` 的 timestamp 是放置时刻（不是提交时刻）            |
| `whenBusy`           | PiHarness 只透传 `followUp` / `steer`；`reject` 是 pi-durable 的能力但**未暴露**——要拒收只能在 API 层 `busy()` 预检（有 TOCTOU）或扩展 PiHarness                     |
| `steer`              | **不打断模型流**。注入点是 `postTools`（当前工具轮全部结束后）并加入**同一个 run**；纯文本流式期间的 steer 会等本轮 run 结束后作为**新 run** 执行，不改变本次回答    |
| `followUp`           | 只在 **final boundary** 被选中，开新 run                                                                                                                             |
| `abort(operationId)` | 若该条仍在 `queued` → 只撤这一条（`unanswered/aborted`）；若已 `placed` → **退化为整会话 abort**（连带同 run 其它输入与子会话工作）。返回 `false` 只表示"没有可撤的" |
| `abort()`            | 整会话中止，恒 `true`                                                                                                                                                |
| `wait`               | 只在 `done` / `unanswered` 时 resolve；返回 `{operationId, session, status, reason?, text?}`；未知 id 返回 `unanswered/not_found`，**不抛错**；`signal` 只停止等待   |
| 幂等                 | 同一 `operationId` 返回 `PiReceipt.accepted === false`；`accepted` 是准入前的预读（不在 Session line 上），并发重复不保证"恰好一次 false"                            |
| 状态集               | `queued / placed / done / unanswered`，**没有 `withdrawn`**；`reason` ∈ `aborted / not_found / reset / model_error / no_model / stale / faulted`                     |
| `fork`               | **对象方法，不是路由**：`AgentSession.fork(fromId)` 分叉并播种 `settled:` 基线；目前只有测试调用它                                                                   |

---

## 12. 限额与成本

| 资源      | 上限                                                                                                            | 处理                                                         |
| --------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| DO SQLite | 单库 10GB 量级                                                                                                  | 转录按会话软上限（如 5k entries）+ compaction                |
| SSE 连接  | 打开最小间隔 1 秒/用户                                                                                          | 超额 429                                                     |
| 容器      | 1/会话（`<userId>:<conversationId>`）；空闲回收用 `setInactivityTimeout(10*60*1000)` 显式设置（不依赖平台默认） | 冷启动提示                                                   |
| 模型      | 每轮 `max_tokens` 4096；每 run 最多 12 轮                                                                       | 超出 `abort` 并告知                                          |
| 工作区    | 提交前 > 1 GiB；上传配额 50 MiB，单文件 10 MiB                                                                  | 413 `{reason:'workspace_full'}`（上传可为 `file_too_large`） |

---

## 13. 部署与升级

```
wrangler.jsonc
  ├─ durable_objects: SESSION(AgentSession) / SANDBOX(Sandbox)
  ├─ migrations v1 new_sqlite_classes: ["AgentSession", "Sandbox"]
  ├─ containers: SANDBOX(Sandbox)   # 自写 DO；dockerfile 指向 ./sandbox/Dockerfile（不是仓库根应用镜像）
  ├─ vars: PROVIDER / MODEL / FALLBACK_VFS=false
  └─ secrets: OPENAI_API_KEY | ANTHROPIC_API_KEY
```

- **版本锁定**：`pi-durable@1.1.0`、`agents@0.28.0` 精确版本（宿主 API 是 experimental）。
- **升级流程**：本地跑验收清单 → 预发（`env.preview`）→ 用对象方法 `fork` 复制一个真实会话做冒烟（没有 HTTP 路由）→ 生产。
- **数据兼容**：宿主 migrations 由 `SqliteStorage` 自己跑；升级前备份 `entries`（导出 JSONL）。
- **回滚**：Worker 版本回滚即可；表结构向前兼容由宿主 migrations 保证，旧 Worker 不保证读新表 → 回滚窗口 ≤ 1 个版本。

---

## 14. 验收清单（实现阶段的 Definition of Done）

1–11 是**功能**（本地可验），12–17 是**平台事实**（来自 `@cloudflare/sandbox@1.0.3` 源码 + 本地 Docker 实测；标 ✅ 的已有结论，剩余未知写在 §17）。

| #   | 验什么                      | 通过标准（验法）                                                                                                                                                                                                                                                   |
| --- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | 基本对话                    | prompt → `message_update` 流 → `entry_appended` → `run_end`，刷新后仍在                                                                                                                                                                                            |
| 2   | 工具闭环                    | bash 执行、输出流式、`tool_execution_end` 带 entry                                                                                                                                                                                                                 |
| 3   | 幂等                        | 同一 `operationId` 重投，只有一条 `pi.user`                                                                                                                                                                                                                        |
| 4   | 中断恢复                    | 流式中 kill DO，重连拿到新 snapshot，含 partial 或 retry                                                                                                                                                                                                           |
| 5   | 工具中断                    | 执行中 kill，重连后该工具为 failed，消息含 "may have partially run"                                                                                                                                                                                                |
| 6   | 溢出                        | 人为灌事件触发 snapshot 替换，客户端能整体重置                                                                                                                                                                                                                     |
| 7   | 多会话                      | 同一 DO 内 3 个会话并发，事件不串                                                                                                                                                                                                                                  |
| 8   | fork                        | 从会话 A 分叉，B 能看到 A 的历史且互不影响                                                                                                                                                                                                                         |
| 9   | 鉴权                        | 无 cookie / 无效 cookie / 他人 sid 分别 401/401/404（Bearer 用例 M3 再补）                                                                                                                                                                                         |
| 10  | 限额                        | 1 秒内第 2 条 SSE 得 429；33KB prompt 得 413                                                                                                                                                                                                                       |
| 11  | 容器回收后的行为            | 回收后再调用能冷启动成功；未开备份时文件按预期缺失（验法：等平台 inactivity 超时后重调）                                                                                                                                                                           |
| 12  | 容器冷启动耗时              | ✅ **已实测**：首次 6.8s（含镜像构建）、缓存后重启 0.41s、温 0.09s（验法：`examples/minimal` + 本地 Docker）                                                                                                                                                       |
| 13  | inactivity timeout          | ✅ **配置已确认**：`setInactivityTimeout(ms)` 每 DO 实例自设、不继承，start 后设 + 构造函数 running 分支补设；官方示例取值 10min / 30min 都有；**平台默认值源码里没有**，仍需部署确认                                                                              |
| 14  | `container.exec` 的完整选项 | ✅ **已确认**：`{cwd, env, user, signal, pty, stdin, stdout, stderr}`，无 `timeout`；`exec` **启动即 resolve**，流式与 `output()` 二选一；**官方示例明确不用 `AbortSignal.timeout()`**（退出后仍触发）→ 自建 `AbortController` + `clearTimeout`；`kill()` 前先判活 |
| 15  | `DirectoryBackup`           | ✅ **已实测**（本地 R2，`examples/backup-workspace`）：备份 `272B / tar+zstd/1` → `destroy()` 容器 → restore **0.45s** → 文件内容一致；必须 `export { DirectoryBackupGateway } from "@cloudflare/sandbox"` + R2 绑定                                               |
| 16  | 镜像与 `sandbox-shim`       | ✅ **已实测**：按官方 Dockerfile 拷 shim 后，`Files.writeFile/readFile` 正常（204 / 原文返回）；任意基础镜像 + shim 即可                                                                                                                                           |
| 17  | Worker → SANDBOX DO RPC     | ✅ **已实测**：`env.SANDBOX.getByName("t1").exec(argv)` 端到端跑通，返回 `{exitCode,stdout,stderr}`                                                                                                                                                                |

---

## 15. 未决决策（默认值已给，可直接采纳）

| #   | 决策         | 默认                                                        | 备选                                     |
| --- | ------------ | ----------------------------------------------------------- | ---------------------------------------- |
| 1   | DO 粒度      | **1 用户 1 DO**                                             | 1 会话 1 DO（贵、隔离强）                |
| 2   | 容器         | **1 用户 1 容器，按 session 分目录**                        | 1 会话 1 容器                            |
| 3   | 工作区持久化 | 默认关；启用则用 `DirectoryBackup`（存 R2，可恢复到新容器） | 自己 tar 到 R2                           |
| 4   | compaction   | **宿主默认阈值**，不手动暴露                                | 暴露 `/compact` 按钮                     |
| 5   | 鉴权         | **better-auth 会话（多用户）**                              | Bearer 脚本访问（M3，需 per-user token） |

---

## 16. 风险

| 风险                  | 影响                   | 缓解                                                                                              |
| --------------------- | ---------------------- | ------------------------------------------------------------------------------------------------- |
| 宿主 API experimental | 升级破坏               | 精确锁版本 + 验收清单 + 预发                                                                      |
| 容器冷启动            | 首次工具调用体验       | 实测：首次 6.8s（含镜像构建）、重启 0.4s、温 0.09s → 只在镜像未预热时需要 `warming`，常规无需预热 |
| prompt injection      | 工具被诱导执行危险命令 | 容器隔离、无外网凭据、命令审计日志                                                                |
| 长会话膨胀            | DO 存储与延迟          | compaction + 每会话 entry 软上限                                                                  |
| SSE 长连接            | DO 并发被占            | 2 连接/用户 + 15min rotate                                                                        |

---

## 17. 仍未确认（源码里找不到依据，或必须真部署）

| #   | 未知                                                  | 状态                        | 怎么解决                                         |
| --- | ----------------------------------------------------- | --------------------------- | ------------------------------------------------ |
| 1   | 平台 inactivity 默认值                                | 源码/文档都没有             | 部署后空转观察；我们已显式设 10min，不再依赖默认 |
| 2   | `snapshotContainer` 的快照存哪、配额、保留期          | 未找到                      | 部署后实测，若不可控就只用 DirectoryBackup       |
| 3   | `start({directorySnapshots})` 的运行时语义            | 只有类型，无示例            | 需要时用最小 demo 试                             |
| 4   | `output()` 与流式能否混用                             | 官方代码从不混用            | 设计上二选一（已在 §9.4 约束）                   |
| 5   | `setInactivityTimeout` 最小值 / 是否被 `start()` 重置 | 未找到                      | 实测：连续 start 后读回行为                      |
| 6   | 生产环境冷启动                                        | 本地 Docker ≠ CF Containers | 上线前用 preview 环境测一次                      |

> 1–5 都不阻塞 M1/M2 的实现：设计已经选了"显式设置 + 二选一 + 只用 DirectoryBackup"的安全路径。

## 附录 A：与旧设计的差异（已废止）

| 旧设想                                             | 现在                                |
| -------------------------------------------------- | ----------------------------------- |
| 自建 `entries/run/submissions/usage/events` 5 张表 | 全部删除，用宿主的                  |
| 自建 alarm 驱动续跑                                | 宿主 `wake` job                     |
| `SessionBackend` 两个实现                          | 只有一个宿主，接缝消失              |
| Registry DO                                        | `sessions.list()`                   |
| 自己实现 fork / compact                            | `sessions.fork()` / 宿主 compaction |

## 附录 B：图断言验证账本

七张 Excalidraw 图的每条技术断言都按下面的仓库/版本核对过。改图前先查这张表；表里没有的断言，先补一行再画。

| #   | 断言                                                                                                                                                                                                                     | 出处（仓库@tag : 路径:行）                                                                                                                      | 图            |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| 1   | 任务五态 `pending/running/waiting/completing/terminal`                                                                                                                                                                   | pi@v1.1.0 : `src/types.ts:486-525`                                                                                                              | 状态机        |
| 2   | 相位只有 `prepare/request/tools/retry/poll`                                                                                                                                                                              | pi@v1.1.0 : `src/harness/generation.ts:51-90`                                                                                                   | 状态机        |
| 3   | `classify` 是 `request` / `poll` 末尾的函数，不是相位                                                                                                                                                                    | pi@v1.1.0 : `src/harness/generation.ts:209,231,419`                                                                                             | 状态机        |
| 4   | 工具轮结束 = handoff 新 generation 任务（run 不变）                                                                                                                                                                      | pi@v1.1.0 : `src/harness/generation.ts:635-643,674-676`                                                                                         | 状态机 / 时序 |
| 5   | 退避在 `retry` 相位、状态仍是 `running`（不落 waiting）                                                                                                                                                                  | pi@v1.1.0 : `src/harness/generation.ts:211-222`、`src/harness/scheduler.ts:1313`                                                                | 状态机        |
| 6   | `completing` = 结果已定但 owned 工作仍存活                                                                                                                                                                               | pi@v1.1.0 : `src/types.ts:509-515`、`src/harness/scheduler.ts:1036-1044`                                                                        | 状态机        |
| 7   | `tools` 相位逐个启动并等待；仅 `sequential` 轮如此（默认 parallel）                                                                                                                                                      | pi@v1.1.0 : `src/harness/generation.ts:233-250`、`src/harness/agent.ts:68`                                                                      | 状态机        |
| 8   | `submit()` 写 submission：**空闲**时同一次提交写 `placed` + `pi.user` + startRun；**忙**时写 `queued` 并入 inbox 队列                                                                                                    | pi@v1.1.0 : `src/harness/submissions.ts:171-175,199-205`                                                                                        | 时序          |
| 9   | `pi.user` 在放置边界写入，timestamp 是放置时刻                                                                                                                                                                           | pi@v1.1.0 : `src/harness/inbox.ts:96-100`                                                                                                       | 时序          |
| 10  | snapshot = entries / run / generation / tools / compactions / inbox / agent / usage                                                                                                                                      | pi@v1.1.0 : `src/harness/events.ts:35-53`                                                                                                       | 时序 / 客户端 |
| 11  | partial 按 `progress.partialIntervalMs`（默认 100ms）提交到 `pi.live`                                                                                                                                                    | pi@v1.1.0 : `src/harness/generation.ts:357-412`                                                                                                 | 时序          |
| 12  | `tool_execution_end` 在失败/孤儿时可无 `entry`                                                                                                                                                                           | pi@v1.1.0 : `src/harness/events.ts:76-77`                                                                                                       | 时序          |
| 13  | 同 commit 内先 settle submission、删 run，再 `run_end`                                                                                                                                                                   | pi@v1.1.0 : `src/harness/live.ts:87-95`、`src/harness/events.ts:323-329`                                                                        | 时序          |
| 14  | `WatchEnd.reason` 只有 `stopped/cancelled/session_closed/retired/listener_error`                                                                                                                                         | pi@v1.1.0 : `src/types.ts:867-869`                                                                                                              | 客户端        |
| 15  | 溢出时未送达批次被一个 snapshot 取代                                                                                                                                                                                     | pi@v1.1.0 : `src/harness/events.ts:136-138`                                                                                                     | 客户端        |
| 16  | replay 规则：存储意图与当前注册都 `safe` 才重跑；默认 `unsafe`                                                                                                                                                           | pi@v1.1.0 : `src/harness/tool.ts:88,98`、`src/harness/types.ts:216-217`                                                                         | 工具执行      |
| 17  | 截断默认 50KB / 2000 行                                                                                                                                                                                                  | pi@v1.1.0 : `src/truncate.ts:11-12`                                                                                                             | 工具执行      |
| 18  | 进度按 `PROGRESS_BYTES_PER_SECOND = 100*1024` 节流                                                                                                                                                                       | pi@v1.1.0 : `src/harness/output.ts:261,327`                                                                                                     | 工具执行      |
| 19  | 表前缀默认 `pi_`，禁止 `_cf_` 开头                                                                                                                                                                                       | agents@0.28.0 : `packages/agents/src/harness/pi/session-store.ts:31,64-73`                                                                      | 架构          |
| 20  | 业务表 8 张（entries / tasks / submissions / documents / document*revisions / conversations / durable_metadata / record_ids）；加上迁移记账表 `durable_schema`（被前缀成 `pi_durable_schema`）实际共 9 张 `pi*` 前缀的表 | pi@v1.1.0 : `src/storage/sqlite/migrations.ts:10-95`（8 张业务表）+ `:106-109`（`durable_schema`）；agents@0.28.0 : `session-store.ts:43,70-74` | 架构          |
| 21  | `pi.usage` 两个桶：models / tools                                                                                                                                                                                        | pi@v1.1.0 : `src/harness/usage.ts:8-21`                                                                                                         | 能力归属      |
| 22  | `sessions.list/create/fork` 都存在                                                                                                                                                                                       | agents@0.28.0 : `packages/agents/src/harness/pi/harness.ts:706,719,736`                                                                         | 能力归属      |
| 23  | `@cloudflare/sandbox@1.0.3` 无 `getSandbox()` / `sleepAfter`                                                                                                                                                             | sandbox-sdk@1.0.3 : 全仓 grep 0 命中                                                                                                            | M2            |
| 24  | `container.exec` 无 `timeout`，有 `signal`                                                                                                                                                                               | workers-types@5.20261016.1 : `index.d.ts:3958-3967`                                                                                             | M2            |
| 25  | `Files` 不做路径沙箱（只校验非空/无 NUL，相对路径需绝对 cwd）                                                                                                                                                            | sandbox-sdk@1.0.3 : `src/files/files.ts:248-262`                                                                                                | M2            |
| 26  | `DirectoryBackup` 需导出的 gateway + R2 + `prefix` 以 `/` 结尾 + 单容器串行                                                                                                                                              | sandbox-sdk@1.0.3 : `src/directory-backup/directory-backup.ts:60-86`                                                                            | M2            |

> 与本表冲突的旧断言（如“read/write/edit 都 safe”“submit 即写 pi.user”“run_end 是 end 原因”）已全部修正；“我方策略”（15min rotate、lag、连接数上限、限流）不在此表，属于设计选择。
