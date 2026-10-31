# Lore VCS 授权：OAuth-only（user 面）；admin Agent API 保持不变

> 状态：已实现（user 面）；只为 lore 的用户侧设计 OAuth，**不设计 agent-key 迁移期**。
> 范围：lore 控制面 + pi-durable user MCP（`/api/mcp/vcs`）。
> 非范围：admin 平面（Agent API / `sa_admin_` agent key / admin panel automation）保持现状，本文不修改它。
> 图（与本文逐节点对齐）：
>
> - [VCS auth (OAuth implemented): grants, one VCS](https://app.excalidraw.com/s/9Zq6XgRe98z/3XFtTJmQeuH)
> - [pi-durable MCP (OAuth user / unchanged admin)](https://app.excalidraw.com/s/9Zq6XgRe98z/2HKKSdtltm)
> - [JWT claims (OAuth implemented): user token + lore JWT](https://app.excalidraw.com/s/9Zq6XgRe98z/AvCuGxXPn1P)
>
> Dark-mode version record: [docs/diagrams/README.md](diagrams/README.md)

## 0. 实现状态

**状态：implemented（user 面），admin 不变。** 以下按仓库中的代码核对；测试结果见本节末尾。

**Data plane caveat (2026-10-28):** the OAuth control plane works end to end on dev, and the lore CLI completed clone → branch → commit → push through a `kubectl port-forward` to the in-cluster `lore:41337`. The public `vcs.tokenaissance.com:41337` is Cloudflare-proxied; Cloudflare does not route that port. Public `grpc://`/`lores://` fail and public QUIC times out. The in-cluster QUIC listener works with ALPN `urc/0.2`; lore CLI 0.11/0.12 actually uses gRPC even for `lore://`. To expose the data plane, use a 443 gRPC ingress (new host, Cloudflare gRPC on), or Spectrum/DNS-only for 41337.

已落位（user 面）：

- **OAuth AS 模块**：`src/server/oauth/domain.ts`、`ports.ts`、`repository.ts`、`use-cases.ts`、`signing.ts`、`secrets.ts`、`deps.ts`、`http.ts`
- **token 端点**：`POST /api/oauth/token`（`src/routes/api/oauth/token.ts`），支持 `authorization_code`、`refresh_token`、`client_credentials`、`urn:ietf:params:oauth:grant-type:device_code`、`urn:ietf:params:oauth:grant-type:token-exchange`
- **设备码端点**：`POST /api/oauth/device_authorization`（`src/routes/api/oauth/device_authorization.ts`）；撤销 `POST /api/oauth/revoke`（`src/routes/api/oauth/revoke.ts`）
- **交互页**：`/oauth/authorize`（登录 + consent）、`/oauth/device`（设备码批准），TanStack file routes 在 `src/routes/oauth/`；`src/server.ts` 只保留 discovery/JWKS
- **元数据**：`GET /.well-known/oauth-authorization-server`；`/.well-known/oauth-protected-resource` 带 `authorization_servers`
- **MCP vcs OAuth**：`src/server/vcs/mcp.ts` 只接受 `aud=mcp` 的 OAuth access token，`vcs_auth` 走 `exchangeForLore()`（RFC 8693）换 `aud=lore-service` 的 lore JWT；不再接受 `sa_admin_` agent key
- **表**：`oauth_client`、`oauth_consent`、`oauth_code`、`oauth_refresh_token`、`oauth_device_code`（SQLite 定义在 `src/config/db/schema.sqlite.ts`；Postgres / MySQL 方言同步在 `schema.postgres.ts` / `schema.mysql.ts`）

未改动（admin 面）：admin MCP 仍走 `authenticateAdmin` 的 agent key，Admin API 仍接受 better-auth session / agent key；`src/server/admin/*` 与 admin 路由未改。

验证：`tests/oauth.test.ts` 14/14、`tests/vcs-mcp.test.ts` 15/15、`npx tsc --noEmit` 0 errors、`pnpm cf:build` 通过；dev 上 device flow → token → exchange → MCP `vcs_auth` 通过，lore CLI 在集群内完成 clone/branch/commit/push。§13 的切片与仓库的实际代码一致。

## 1. 决策

1. **OAuth 2.1 Authorization Server 放在 pi-durable Worker**；lore 仍是 resource server，用 JWKS 验签，不存任何 token。
2. **user MCP 不再接受 agent key**（lore 本来就只接受 `aud=lore-service` 的 JWT）；也不做从 B2 到 OAuth 的迁移期。**admin Agent API 的 agent key 保留**（见 §7.5）。
3. 三类用户侧客户端、三条 grant：
   - 桌面 harness（DSH / Codex / Claude Code）：Authorization Code + PKCE，loopback 回调。
   - 云端 agent（有人拥有）：Device Authorization Grant（RFC 8628）。
   - CI / 自治 agent：Client Credentials（`private_key_jwt` 暂未实现）。
4. `vcs_auth` 只做 **RFC 8693 token exchange**：`aud=mcp` 的 access token → `aud=lore-service` 的 lore JWT，保留 `sub`；`act` 在 exchange 时写为 `{sub: azp}`，若 subject token 已有 `act` 则保留。
5. **user 面是 OAuth；admin 面保持现有模型**：人类管理员用 better-auth session，automation agent 用 `sa_admin_` agent key 调 admin MCP（再由它调 Admin API）。admin OAuth 不是本次改动。

### 为什么

B2 的 agent key 是“管理面自动化 agent”的机器凭证，不是终端用户的授权凭证。终端用户需要：

- 自己的身份（`sub=user`），不是“某个 agent”；
- 自己的同意（consent），不是管理员发的长期 key；
- 按资源收窄的 scope（`lore:read` / `lore:write`），不是一把通吃的 key；
- 桌面/云端/CI 各自合适的 grant，而不是同一套非交互模型。

admin 平面不需要跟着变：它本来就是机器/管理员的自动化入口，agent key 已经满足 RBAC、哈希存储、吊销和审计。把它一起迁 OAuth 是额外范围，不是这次的目标。

保留的好设计：Worker 自签 RS256 JWT、lore 用 JWKS 验签、5 分钟 TTL、`root_domains`、`env`、dev/prod 隔离。

## 2. 角色、grant、token

| 客户端                  | 场景                   | 凭证 / Grant              | token 的 `sub` | `aud`                  |
| ----------------------- | ---------------------- | ------------------------- | -------------- | ---------------------- |
| 桌面 harness            | 交互，有浏览器         | Authorization Code + PKCE | 用户           | `mcp` → `lore-service` |
| 云端 agent（delegated） | 非交互，用户可批准一次 | Device Code               | 用户           | `mcp` → `lore-service` |
| CI / 自治 agent         | 无人值守               | Client Credentials        | 服务账号       | `mcp` → `lore-service` |
| admin 人类              | 管理面板               | better-auth session       | 管理员         | —（不经过 lore）       |
| admin automation        | 管理面板自动化         | `sa_admin_` agent key     | agent 账号     | —（不经过 lore）       |

token 分层（只覆盖 lore 路径）：

- **user access token**：`aud=mcp`，给 `mcp-vcs`；`sub=user|service`，`azp=client`，`scope=lore:read lore:write`。
- **lore JWT**：`aud=lore-service`，由 `vcs_auth` exchange 得到；`sub` 保留，`permissions` + `root_domains` + `env`。
- **admin 凭证**：agent key 或 better-auth session；不是 lore token，不进入 lore。

## 3. 架构图对齐

### 3.1 Lore VCS（scene `3XFtTJmQeuH`）

```
Desktop harness ──PKCE──────────┐
Cloud agent ────device code────▶ OAuth AS (Worker) ──access token──▶ MCP resource server
CI / autonomous ─client creds───┘                                        │
                                                                         ├──lore JWT──▶ ingress-nginx ──auth-url──▶ vcs-authz ──▶ Lore VCS ──fragments──▶ lore-store
                                                                         └──vcs_health──▶ vcs-authz ──health_check──▶ Lore VCS
```

| 节点                | 含义                                                        |
| ------------------- | ----------------------------------------------------------- |
| Desktop harness     | PKCE · loopback；DSH / Codex / Claude Code                  |
| Cloud agent         | Device Code（RFC 8628）                                     |
| CI / autonomous     | Client Credentials                                          |
| OAuth AS (Worker)   | `/oauth/authorize` · `/api/oauth/token`；PKCE、refresh 轮换 |
| MCP resource server | `vcs_auth` 做 RFC 8693 exchange                             |
| Lore VCS            | 验 JWKS、`aud`、`permissions`；41337 gRPC + QUIC（集群内）  |
| lore-store          | 10 Gi PVC                                                   |
| vcs-authz           | `/authz` · `/health` · `/readyz` · `/livez`                 |

边：`PKCE`、`device code`、`client credentials`、`access token`、`lore JWT`、`fragments`、`vcs_health`、`health_check`。

**Data plane boundary:** the diagram's `Lore VCS` node is the in-cluster service. The public `vcs-grpc.tokenaissance.com` path goes through Cloudflare gRPC, ingress-nginx, `vcs-authz`, and then `lore:41337`; the public 41337 data path and public QUIC are not routed. The CLI holds the lore JWT and reaches the VCS only over 443 gRPC.

### 3.2 pi-durable MCP（scene `2HKKSdtltm`）

```
User harness ──PKCE / device / creds──▶ OAuth AS ──user token (aud=mcp)──▶ mcp-vcs ──lore JWT──▶ Lore VCS

Admin user ──session (better-auth)──────────────────────────────────────▶ Admin API
Admin automation ──agent key (existing)──▶ admin MCP ──admin ops──▶ Admin API
```

| 平面  | 节点                                                                                     | 约束                                               |
| ----- | ---------------------------------------------------------------------------------------- | -------------------------------------------------- |
| User  | User harness → OAuth AS → `mcp-vcs` → Lore VCS                                           | 只接受 `aud=mcp`；工具仅 `vcs_auth` / `vcs_health` |
| Admin | Admin user → Admin API（session）；Admin automation → admin MCP → Admin API（agent key） | 沿用现状；不经过 OAuth AS，不经过 lore             |
| 共享  | pi-durable Worker                                                                        | user 面新增 OAuth；admin 面不改                    |
| Lore  | Lore VCS                                                                                 | 只接受 `aud=lore-service`                          |

边：`PKCE / device / creds`、`user token · aud=mcp`、`lore JWT`、`session`、`agent key (existing)`、`admin ops`。

**边界**：`mcp-vcs` 只接受 `aud=mcp` 的用户/服务 token；`admin MCP` 只接受 agent key（automation），`Admin API` 接受 session 或 agent key。两套凭证不互换，也不引入 `aud=admin` 的 OAuth token。

**Data-plane caveat**：User 面的 `Lore VCS` 是集群内服务；当前公共 `vcs.tokenaissance.com:41337` 被 Cloudflare 代理挡住，CLI 只能通过集群内/port-forward 或未来的 443 gRPC/Spectrum/DNS-only 路径访问。图上的 `lore JWT` 是 token flow，不代表公共数据面已打通。

## 4. Clean Architecture

### 4.1 四层

| 层                   | 内容                                                                                                                                                                                     |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Entities             | `User`、`ServiceAccount`、`OAuthClient`、`Consent`、`AuthorizationCode`、`DeviceCode`、`RefreshToken`、`Claims`、`Scope`、`Audience`、`Environment`                                      |
| Use Cases            | `authorize`、`exchangeCode`、`refresh`、`clientCredentials`、`deviceAuthorization`、`pollDeviceCode`、`approveDevice`/`denyDevice`、`exchangeForLore`、`revokeRefresh`、`verifyMcpToken` |
| Interface Adapters   | OAuth HTTP routes、`mcp-vcs` tool handlers、CLI/DSH plugin、lore 的 JWKS verifier；admin API 是既有 adapter，本次不改                                                                    |
| Frameworks & Drivers | Cloudflare Worker、D1、better-auth（含 admin session）、WebCrypto（RS256/PKCE）、TanStack Start                                                                                          |

### 4.2 依赖规则

```
adapters (HTTP / MCP / CLI) ──▶ use-cases ──▶ entities
        ▲                         ▲
        │                         │ ports
   frameworks (D1, crypto) ───────┘
```

- `entities` / `use-cases` 不 import `hono`、`cloudflare:*`、`better-auth`、D1。
- `use-cases` 只依赖 **ports**（`ClientRepository`、`ConsentRepository`、`CodeRepository`、`RefreshRepository`、`DeviceRepository`、`Clock`、`TokenSigner`、`Secrets`）。
- D1、WebCrypto、better-auth 是 **infra**，实现 ports，方向朝内。
- `lore` 不在本 Worker 依赖里；它只消费 JWKS。
- admin 平面的 agent key / session 属于既有 adapter；本次不把它拉进 OAuth use-cases。

### 4.3 代码落位（stack mapping）

| 层            | 路径（实现位置）                                                           |
| ------------- | -------------------------------------------------------------------------- |
| Entities      | `src/server/oauth/domain.ts`                                               |
| Use Cases     | `src/server/oauth/use-cases.ts`                                            |
| Ports         | `src/server/oauth/ports.ts`                                                |
| HTTP adapter  | `src/server/oauth/http.ts`；`src/routes/api/oauth/*`、`src/routes/oauth/*` |
| MCP adapter   | `src/server/vcs/mcp.ts`（现有，改成 OAuth-only）                           |
| JWKS/signing  | `src/server/oauth/signing.ts`（复用 `src/server/vcs/auth.ts`）             |
| D1 repos      | `src/server/oauth/repository.ts` + `src/config/db/schema.*.ts`             |
| Crypto        | `src/server/oauth/secrets.ts`（WebCrypto：RS256、PKCE S256）               |
| Login/session | `src/core/auth/index.ts`（better-auth，复用；admin session 也在这里）      |
| Admin adapter | `src/modules/admin-access/*`、`src/server/admin/*`（保持现状）             |

### 4.4 代码示例（≤50 行）

```ts
// src/server/oauth/use-cases.ts
export interface Clock {
  now(): number;
}
export interface Signer {
  sign(claims: Claims): Promise<string>;
}
export interface Clients {
  find(clientId: string): Promise<Client | null>;
}
export interface Consents {
  has(userId: string, clientId: string, scopes: string[]): Promise<boolean>;
}

export interface IssueInput {
  clientId: string;
  userId?: string;
  scopes: string[];
  audience: 'mcp' | 'lore-service';
  env: 'development' | 'production';
}

export async function issueAccessToken(
  input: IssueInput,
  deps: { clock: Clock; signer: Signer; clients: Clients; consents: Consents }
) {
  const client = await deps.clients.find(input.clientId);
  if (!client) throw new OAuthError('invalid_client');
  if (
    input.userId &&
    !(await deps.consents.has(input.userId, client.id, input.scopes))
  ) {
    throw new OAuthError('invalid_grant');
  }
  const now = deps.clock.now();
  const claims: Claims = {
    iss: ISSUER,
    aud: input.audience,
    sub: input.userId ?? client.serviceAccountId,
    azp: client.id,
    scope: input.scopes.join(' '),
    env: input.env,
    iat: now,
    exp: now + 300,
    jti: crypto.randomUUID(),
  };
  return {
    access_token: await deps.signer.sign(claims),
    token_type: 'Bearer',
    expires_in: 300,
  };
}
```

## 5. 数据模型

只增 OAuth 相关表；**`apikey` 保留给 admin 平面**，不删。

| 表                    | 关键字段                                                                                                                                             |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `oauth_client`        | `client_id`、`name`、`redirect_uris`、`grant_types`、`scopes`、`public`、`client_secret_hash`、`private_key_jwk`、`service_account_id`、`created_by` |
| `oauth_consent`       | `user_id`、`client_id`、`scopes`、`created_at`、`revoked_at`                                                                                         |
| `oauth_code`          | `code_hash`、`client_id`、`user_id`、`redirect_uri`、`code_challenge`、`code_challenge_method`、`scope`、`audience`、`expires_at`、`used_at`         |
| `oauth_refresh_token` | `refresh_hash`、`client_id`、`user_id`、`scope`、`audience`、`env`、`expires_at`、`rotated_from`、`revoked_at`                                       |
| `oauth_device_code`   | `device_code_hash`、`user_code`、`client_id`、`user_id`、`scope`、`audience`、`expires_at`、`approved_at`、`denied_at`                               |

复用 `user`、`user_role`、`role`。`apikey` / `user.type='api'` 继续服务 admin 平面。

## 6. 接口

| 方法/路径                                     | 用途                                                                                                                                                           |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /oauth/authorize`                        | PKCE 授权码；登录 + consent                                                                                                                                    |
| `POST /api/oauth/token`                       | `authorization_code`、`refresh_token`、`urn:ietf:params:oauth:grant-type:device_code`、`client_credentials`、`urn:ietf:params:oauth:grant-type:token-exchange` |
| `POST /api/oauth/device_authorization`        | 设备码 + `user_code`（当前仅 public client）                                                                                                                   |
| `POST /api/oauth/revoke`                      | 撤销 refresh（access token 无状态，只能过期）                                                                                                                  |
| `GET /.well-known/oauth-authorization-server` | AS metadata（RFC 8414）                                                                                                                                        |
| `GET /.well-known/oauth-protected-resource`   | MCP/lore resource metadata（RFC 9728）                                                                                                                         |
| `GET /.well-known/jwks.json`                  | 现有 JWKS                                                                                                                                                      |
| `POST /api/mcp/vcs`                           | user 平面：`vcs_auth`、`vcs_health`                                                                                                                            |
| admin 端点                                    | **保持现状**（session → Admin API；agent key → admin MCP → Admin API）；不新增 `aud=admin` OAuth                                                               |

`resource` 参数（RFC 8707）当前仅由客户端发送、服务端不读取；audience 固定为 `mcp` / `lore-service`。`token-exchange` 用 RFC 8693，并对请求 scope 做 subject ∩ requested 的降权。

## 7. 流程

### 7.1 桌面（PKCE）

1. CLI 生成 `code_verifier` / `code_challenge`，打开浏览器到 `/oauth/authorize`（`client_id`、`redirect_uri=http://127.0.0.1:<port>/callback`、`scope`、`resource`、`state`）。
2. 用户登录（better-auth）+ consent。
3. 回调拿到 `code`；`POST /api/oauth/token`（`code_verifier`）→ access + refresh。
4. access token（`aud=mcp`）用于调 `vcs_auth`；换回的 lore JWT 放 `LORE_IDENTITY_TOKEN`；refresh 存 Keychain，轮换。

### 7.2 云端（Device Code）

1. `POST /api/oauth/device_authorization` → `device_code`、`user_code`、`verification_uri`、`interval`。
2. agent 展示 `user_code`；用户在自己设备上批准。
3. agent 轮询 `/api/oauth/token`（`device_code`）：`authorization_pending` / `slow_down` → 通过后拿到 `aud=mcp` 的 user token；再按 §7.4 换 lore JWT。

### 7.3 CI / 自治（Client Credentials）

1. 注册 confidential client（secret；`private_key_jwt` 暂未实现）。
2. `POST /api/oauth/token`（`client_credentials`、`scope`、`resource`）→ `aud=mcp` 的 service token；无 refresh。用前按 §7.4 换 lore JWT。
3. token 的 `sub` 是 service account，不是用户。

### 7.4 Exchange 到 lore

`vcs_auth` 收到 `aud=mcp` 的 token 后：

1. 校验签名、`aud`、`scope`、`exp`。
2. RFC 8693 `token-exchange`：`subject_token` + 请求 scope；服务端按 subject ∩ requested 降权，audience 固定 `lore-service`。
3. 返回 lore JWT：保留 `sub`，`permissions` 由 scope 映射（`lore:read` → `read`，`lore:write` → `read` + `write`），写 `root_domains`、`env`；`act` 为 `{sub: azp}`，若 subject token 已有 `act` 则保留。
4. 客户端拿 lore JWT 直连 lore；lore 用 JWKS 验签。公共数据面当前被 Cloudflare 的 41337 路由挡住，见 §0 caveat；集群内通过，外部需 443 gRPC 或 Spectrum/DNS-only。

### 7.5 Admin（保持现状）

- 人类管理员：better-auth session + Admin API；不经过 OAuth AS。
- automation agent：`sa_admin_` agent key → admin MCP → Admin API；继续按 RBAC 收窄。
- 可选未来：admin automation 迁 client credentials；这是独立工作，**不在本次范围**，也不做迁移期。

## 8. Token claims

| claim          | user token (`aud=mcp`) | lore JWT (`aud=lore-service`)      |
| -------------- | ---------------------- | ---------------------------------- |
| `iss`          | Worker origin          | 同                                 |
| `aud`          | `mcp`                  | `lore-service`                     |
| `sub`          | user / service account | 保留                               |
| `azp`          | client_id              | 保留                               |
| `act`          | —                      | `{sub: azp}`（subject 已有时保留） |
| `scope`        | `lore:read lore:write` | copied from access token           |
| `permissions`  | —                      | `["read","write"]`                 |
| `root_domains` | —                      | `["lore","vcs.tokenaissance.com"]` |
| `env`          | dev/prod               | 同                                 |
| `iat`          | issued at              | issued at                          |
| `exp`          | 300s                   | 300s                               |
| `jti`          | random replay id       | random replay id                   |

图：[JWT claims (OAuth implemented)](https://app.excalidraw.com/s/9Zq6XgRe98z/AvCuGxXPn1P) —— 上图是 11 个 box（exp·iat 合并），jti 见底部 note；下面 12 个 claim 与检查方对应。

admin 平面不使用 OAuth token；agent key / session 由既有机制校验。

## 9. 安全

- PKCE S256，`redirect_uri` 精确匹配，`state` 原样透传给客户端校验；code 一次性、短 TTL。
- device code 按 5s interval 限速并返回 `slow_down`、`user_code` 一次性/过期；`verification_uri` 的 HTTPS 是部署要求，代码不强制 scheme。
- refresh token 哈希存储、轮换、可撤销；重放检测。
- confidential client 用 secret；`private_key_jwt` 字段保留但尚未实现。public client 无 secret：authorization_code 用 PKCE，device_code 用 device flow。
- audience 隔离：`mcp` / `lore-service` 互不通用；admin 凭证不进入 lore。
- scope 最小化；consent 页面展示 client 与 scope。
- token 不进日志/argv；`LORE_IDENTITY_TOKEN` 只走环境变量。
- 审计：`sub`、`azp`、`act`、`env`；admin 操作沿用既有审计。
- JWKS 轮换；`env` 隔离；dev/prod 独立 D1 与 issuer。

## 10. 反过度设计（Musk 五步）

| 步骤       | 结论                                                                                                     |
| ---------- | -------------------------------------------------------------------------------------------------------- |
| Question   | 需要 AS 吗？需要，因为桌面/云端/CI 三种 grant 不能靠一把 key 统一。                                      |
| Delete     | 删除 **user MCP 的** agent-key 分支、lore 迁移期、独立 auth 服务、双路径分支；**不删 admin agent key**。 |
| Simplify   | 一个 Worker、一个 D1、一个 JWKS、一个 `/api/oauth/token`、三种 grant + exchange；admin 面不动。          |
| Accelerate | 复用 better-auth 的登录/session；复用现有 RS256 签名。                                                   |
| Automate   | CI client 注册、token 测试、consent 测试；其余先手工。                                                   |

不做：微服务、Kafka、SAML/SCIM/CIBA、独立 IdP、自建密码体系、admin OAuth 迁移。
只有在出现第二个 D1/第二个 signer 实现时才抽 repository 泛化。

## 11. ADR

- **ADR-1**：OAuth AS 放 Worker，不拆独立服务。
- **ADR-2**：user MCP 不再接受 agent key；lore 只接受 `aud=lore-service` 的 JWT。
- **ADR-3**：一个 `/api/oauth/token` 支持多 grant，不为每个 grant 开一个端点。
- **ADR-4**：user 面用 OAuth；admin 面保持 session + agent key，不迁 OAuth。
- **ADR-5**：MCP → lore 用 RFC 8693 exchange，不做 impersonation。
- **ADR-6**：lore 保持 resource server，不改它的存储/协议。

## 12. 文档同构

| 层级 | 文档                                                                             | 责任             |
| ---- | -------------------------------------------------------------------------------- | ---------------- |
| L1   | 本文 + 三张 Excalidraw                                                           | 架构、边界、决策 |
| L2   | `docs/vcs-mcp.md`（user adapter）、`docs/admin-agent.md`（admin 平面，保持现状） | 端点/工具/字段   |
| L3   | 代码 JSDoc、schema migration 名、ADR 注释                                        | 实现细节         |

对齐规则：改图中的节点/边，必须在同一个变更里改本文的 3.1/3.2 表格；改 audience/scope，必须同步第 8 节与 9 节。图与文不一致视为未完成。

## 13. 实现切片（无迁移）

1. 表 + ports + D1 repos + WebCrypto signer/PKCE。
2. `/oauth/authorize` + `/api/oauth/token`（PKCE）+ JWKS；桌面闭环。数据面仍见 §0 caveat。
3. `/api/oauth/device_authorization` + 轮询；云端闭环。
4. client credentials；CI 闭环。
5. `vcs_auth` 改为 exchange；lore 接受 lore JWT；删掉 **user MCP 的** agent-key 分支。
6. admin 平面**不动**：确认 session / agent key / admin MCP 行为不变；不新增 `aud=admin` OAuth。
7. DSH/CLI 插件改 OAuth 客户端（PKCE / device code；Keychain 存 refresh）。

每个切片带单测 + 一条 e2e（dev Worker + 测试仓库）；admin 平面回归只验证不回归，不改实现。

> Cutover：同一变更里给现有 CI 自动化注册 OAuth client 并切换到 client credentials；不保留双跑窗口。admin 平面不受影响。
