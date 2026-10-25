# 架构设计：Clean Architecture × TanStack Start × Cloudflare

> 代码基线：**保留上游历史**的仓库 `tokenaissance-pi-durable`（起点 `shipany-tanstack@main` `0a72d94`），工作分支 **`dev`**；设计与架构文档在 `docs/`。
> 运行时依据：`DESIGN.md`（协议/状态机/容器的唯一事实来源）；本文只管**代码怎么分层**。

---

## 1. 诊断（先问再开方）

| 维度 | 现在 | 结论 |
|---|---|---|
| 规模 | 单人项目，1 个 Web 应用 + 1 个 Agent 运行时 | 不需要微服务拆分 |
| 变化轴 | ① 会话协议（pi-durable 升级）② 工具实现（sandbox）③ Web 功能（模板自带 SaaS） | 三条轴各自变化频率不同 → 分层边界按轴切 |
| 并发 | 一个用户一个 DO；SSE 每用户 ≤2 条 | 不需要 CQRS / 事件总线 |
| 团队 | 1–2 人 | 目录按"变化原因"聚合（CCP），不按技术名词铺开 |

**已有验证过的接缝**（不是预设的抽象）：Web ↔ Agent 是两个运行时（Workers 服务绑定），这是真实的物理边界，值得一个 Port；sandbox 工具是唯一的外部执行器，值得一个 Port。其余（pi-ai、drizzle、better-auth、TanStack Query）**不抽象**。

---

## 2. 部署拓扑：**一个 Worker**

```
Browser
  │  HTTPS + SSE
  ▼
Worker（单次 wrangler deploy）
  ├─ TanStack Start / Nitro（SSR、server functions、SSE 路由、better-auth、Drizzle）
  ├─ AgentSession DO（PiHarness，一用户一 DO）
  └─ Sandbox DO → Container（sandbox-shim + /workspace/<sid>）
```

依据：TanStack Start 的**自定义 Cloudflare 入口**（就是模板里已有的 `src/server.ts`）可以在 `export default { fetch }` 旁边**具名导出 DO 类**，`wrangler.jsonc` 的 `durable_objects` / `containers` 直接引用这些类。官方参考实现（`tanstack/ai` 的 `examples/sandbox-cloudflare`）就是这么做的：

```ts
// src/server.ts —— 模板已有这个文件，扩展它
import handler from '@tanstack/react-start/server-entry';
import { AgentSession } from './modules/agent/do/agent-session';
import { Sandbox } from './core/sandbox/sandbox';

export { AgentSession, Sandbox };            // ← wrangler 的 class_name 指向这里

export default {
  async fetch(request, env, ctx) {
    return handler.fetch(request, env, ctx);  // SSR + /api/* 全交给 Start
  },
};
```

```jsonc
// wrangler.jsonc
"durable_objects": { "bindings": [
  { "name": "SESSION", "class_name": "AgentSession" },
  { "name": "SANDBOX", "class_name": "Sandbox" }
]},
"containers": [{ "class_name": "Sandbox", "scheduling_policy": "durable_object",
                 "images": { "sandbox": { "dockerfile": "./Dockerfile" } } }],
"migrations": [{ "tag": "v1", "new_sqlite_classes": ["AgentSession", "Sandbox"] }]
```

**为什么改掉"两个 Worker"**：那个方案是为了绕开"Nitro 产物只导出 `{ fetch }`"的假设；实际上 TanStack Start 的自定义入口本来就允许追加具名导出，所以第二个 Worker、service binding、SSE 透传全都不必要。删掉之后：少一个部署、少一跳网络、SSE 直接由同一个 Worker 的 API route 返回。

**代价与验证项**：

| 项 | 说明 |
|---|---|
| 开发循环 | `vite dev` 跑 UI 很快，但 DO/容器要 `cf:build && wrangler dev` 才能真跑；两者并存（UI 用前者，端到端用后者） |
| 包体 | pi-durable + agents + sandbox 进同一个 bundle，需实测 gzip 后是否在 Worker 限制内（Nitro 已开 minify） |
| 冷启动 | 依赖变多，首次冷启动会比纯模板慢；用 M2 图里的实测法复测 |

## 3. 四层映射

| 层 | 目录 | 内容 | 允许依赖 |
|---|---|---|---|
| **Entities** | `src/modules/agent/domain/` | `SessionSummary`、`TranscriptEntry`、`StreamFrame`、`ToolCall`、`Usage`；不变量（如 `status ∈ queued/placed/done/unanswered`） | 无（纯 TS） |
| **Use Cases** | `src/modules/agent/use-cases/` | `submitPrompt`、`watchSession`、`abortSession`、`listSessions`、`forkSession` | 只依赖 ports + domain |
| **Interface Adapters** | `src/modules/agent/adapters/`、`src/server/agent/`、`src/routes/api/`、`src/modules/agent/api/` | `PiHarnessGateway`（服务绑定客户端）、SSE 帧映射、server functions、query keys/options | ports + domain + TanStack |
| **Frameworks & Drivers** | `src/core/`、`src/core/agent-runtime/`、`src/server.ts` | TanStack Start/Nitro、better-auth、Drizzle、DO、PiHarness、Sandbox、pi-ai | 任意 |

依赖方向（源码依赖只向内）：

```
routes / server functions / SSE route        (Adapters)
        │
        ▼
    use-cases  ──►  ports (interface)        (Use Cases)
        │                  ▲
        │                  │ implements
        ▼                  │
    domain            adapters ──►  frameworks
```

**铁律**：`domain` 不 import 任何外部包；`use-cases` 不 import `cloudflare:workers`、`@cloudflare/sandbox`、`drizzle-orm`；`adapters` 可以 import 框架，但只被 server functions 调用，不被 use case 反向依赖。

---

## 4. 两个 Port

```ts
// src/modules/agent/ports/session-gateway.ts —— 会话能力的唯一出口
export interface SessionGateway {
  list(): Promise<SessionSummary[]>;
  create(): Promise<{ id: string }>;
  fork(from: string): Promise<{ id: string }>;
  submit(sessionId: string, input: { text: string; operationId: string }): Promise<{ accepted: boolean }>;
  abort(sessionId: string, operationId?: string): Promise<boolean>;
  messages(sessionId: string): Promise<TranscriptEntry[]>;
  /** SSE 的唯一数据源；实现方负责把 AgentEventStream 归一化成帧 */
  watch(sessionId: string, signal: AbortSignal): AsyncIterable<StreamFrame>;
}
```

```ts
// src/modules/agent/ports/tool-runtime.ts —— 只在 agent worker 内部使用
export interface ToolRuntime {
  exec(sessionId: string, argv: string[], opts: { timeoutMs: number; signal: AbortSignal }): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  read(sessionId: string, path: string): Promise<Response>;
  write(sessionId: string, path: string, data: ReadableStream<Uint8Array>): Promise<void>;
}
```

**不抽象的东西**：不建 `Repository` 包住 DO（DO 本身就是存储边界）；不给 pi-ai 做 Provider 接口（它已经是）；不给 TanStack Query 再包一层（它已经是缓存层）。

---

## 5. TanStack 落位（按 skill 的规则）

| 关注点 | 规则 | 落位 |
|---|---|---|
| 路由 | 文件路由 + pathless layout | `src/routes/_app/sessions.tsx`、`src/routes/_app/sessions.$id.tsx` |
| 数据 | `queryOptions` 工厂 + `ensureQueryData` in loader | `src/modules/agent/api/queries.ts` |
| Query Key | 工厂 + 层级（entity → id → filters） | `src/modules/agent/api/keys.ts` |
| Mutation | `useMutation` + `invalidateQueries`（只失效相关 key） | `src/modules/agent/api/mutations.ts` |
| Server Function | `createServerFn` + zod 校验 + `.functions.ts` | `src/server/agent/session.functions.ts` |
| SSE | **不能用 server function**（要流式响应）→ API route | `src/routes/api/sessions.$id.events.ts` |
| SSR | `setupRouterSsrQueryIntegration` + per-request QueryClient | `src/router.tsx` |
| 上下文 | QueryClient 走 router context | `src/router.tsx` |

**SSE 与 Query 的协作**：`watchSession` 收到 `snapshot` 帧 → `queryClient.setQueryData(keys.detail(id), snapshot)`；`batch` 帧 → 追加到本地消息数组；`end` 帧 → 停止订阅并失效一次 `keys.detail(id)`。

---

## 6. 最小代码样例（40 行，含层级标注）

```ts
// ── Entities ──────────────────────────────────────────────
// src/modules/agent/domain/session.ts
export type SessionStatus = "queued" | "placed" | "done" | "unanswered";
export interface SessionSummary { id: string; status: SessionStatus; updatedAt: number }

// ── Use Case ──────────────────────────────────────────────
// src/modules/agent/use-cases/submit-prompt.ts
import type { SessionGateway } from "../ports/session-gateway";
export async function submitPrompt(
  deps: { gateway: SessionGateway },
  input: { sessionId: string; text: string; operationId: string },
) {
  if (!input.text.trim()) throw new Error("empty prompt");
  return deps.gateway.submit(input.sessionId, input);
}

// ── Adapter（Interface Adapters）──────────────────────────
// src/modules/agent/adapters/pi-harness-gateway.ts
import type { SessionGateway } from "../ports/session-gateway";
export function createSessionGateway(
  env: { SESSION: DurableObjectNamespace<AgentSession> },
  userId: string,
): SessionGateway {
  const stub = () => env.SESSION.getByName(userId);   // 同进程 RPC，无 HTTP
  return {
    list: () => stub().list(),
    create: () => stub().create(),
    fork: (from) => stub().fork(from),
    submit: (id, input) => stub().submit(id, input),
    abort: (id, op) => stub().abort(id, op),
    messages: (id) => stub().messages(id),
    // 流不能走 RPC：拿 DO 的 streaming Response，在 Worker 内直接透传
    watch: async function* (id, signal) {
      const res = await stub().fetch(new Request(`https://do/events/${id}`, { signal }));
      yield* parseSseFrames(res.body!);
    },
  };
}

// ── Controller（Adapters）─────────────────────────────────
// src/server/agent/session.functions.ts
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
const SubmitInput = z.object({ sessionId: z.string(), text: z.string().min(1), operationId: z.string() });
export const submitPromptFn = createServerFn({ method: "POST" })
  .validator((d: unknown) => SubmitInput.parse(d))
  .handler(async ({ data }) => {
    const gw = createSessionGateway(await getAgentBinding());
    return submitPrompt({ gateway: gw }, data);
  });
```

---

## 7. 反过度设计判定（Musk 五步，顺序不变）

| 步骤 | 判断 |
|---|---|
| Question | 真的需要四层吗？需要——因为有两个运行时边界和一个可替换的工具执行器；但**只在 `modules/agent` 内部**分层，模板既有模块不重构。 |
| Delete | 删掉：Repository 层（DO 已是存储边界）、DTO 双向映射器（帧就是 DTO）、事件总线（SSE 已是通道）、`ToolRuntime` 的 VFS 实现（设计明确不降级）。 |
| Simplify | 只有一个 `SessionGateway` 实现、一个 `ToolRuntime` 实现；接口存在只为"use case 可单测 + 运行时可替换"。 |
| Accelerate | 先做 M1（SSE）再补 M2（工具）；模板自带的 auth/db/支付不碰。 |
| Automate | 只自动化两件事：`cf:build` 的类型检查、SSE 帧的契约测试；不搭 e2e 平台。 |

**结论**：不做微服务、不做 CQRS、不做通用 Repository、不做插件化工具系统。两个 Worker 是**部署边界**，不是一个抽象。

---

## 8. 新增目录（只列新增，模板结构不动）

```
（仓库根）
├── wrangler.jsonc                   # durable_objects + containers + migrations（单 Worker）
└── src/
    ├── core/agent-runtime/{agent-session.ts,sandbox.ts,tools.ts}   # DO / 容器（Frameworks 层）
    ├── modules/agent/
    │   ├── domain/{session.ts,entry.ts,frame.ts}
    │   ├── ports/{session-gateway.ts,tool-runtime.ts}
    │   ├── use-cases/{submit-prompt.ts,watch-session.ts,abort-session.ts,list-sessions.ts,fork-session.ts}
    │   ├── adapters/{pi-harness-gateway.ts,sse-watch.ts}
    │   └── api/{keys.ts,queries.ts,mutations.ts}
    ├── server/agent/session.functions.ts
    └── routes/
        ├── _app/{sessions.tsx,sessions.$id.tsx}
        └── api/sessions.$id.events.ts
```

---

## 9. 落地顺序（与 DESIGN.md 的 M1–M3 对齐）

1. **M0（本次）**：模板就位、`pi/agent-do` 分支、本文件 + `DESIGN.md` 附录 B；
2. **M1**：在 `src/server.ts` 导出两个 DO 类；`core/agent-runtime/agent-session.ts` 起 PiHarness + `session.events()`；`SessionGateway` 直连 DO stub；SSE 路由与 `sessions.$id` 页面；
3. **M2**：`ToolRuntime` + sandbox 工具（`replay`：read/write=safe、bash/edit=unsafe）；
4. **M3**：鉴权/限流/审计 + `pi-attachment` 等模板能力接入。

## 10. 与 DESIGN.md 的边界

- `DESIGN.md`：协议、状态机、容器、验收（17 条）、验证账本（附录 B）。
- 本文：代码分层、目录、Ports、TanStack 用法。
- 冲突时：**运行时事实以 DESIGN.md 为准，分层以本文为准**。
