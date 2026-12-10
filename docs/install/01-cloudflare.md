# 部署 Cloudflare 中转

这份给已经接好 Cloudflare 连接器的 Grok Bot 按步骤执行。人先在这个 Bot 里接上 Cloudflare 连接器，然后把本仓库和这份说明交给它。本文不部署现有的中转，也不改别人账号里已经在跑的脚本。

中转是一个 Cloudflare Worker 加一个 D1。飞书事件进 `POST /feishu/<binding_id>/events`，Grok Bot 从 `POST /mcp` 回信。一条绑定是一个飞书应用机器人对一个既有 Grok Bot。路由在中转里完成。

## 和另外两份说明的交接

按这个顺序做。

1. 做完本文的「第一次创建」。这时还没有飞书密钥，也没有例程地址。记下三个名字：Cloudflare 账号、Worker 脚本名、D1 的 database id，以及公网源站 `https://<脚本名>.<workers.dev 子域>`。
2. 按 [02-grok-webhook-routine.md](02-grok-webhook-routine.md) 建 webhook 例程并添加自定义 MCP 连接器。那一份交出：例程的 webhook URL、例程的 webhook Bearer、这条绑定自己的 MCP Bearer。
3. 按 [03-feishu-bot.md](03-feishu-bot.md) 创建飞书应用，发布后取机器人 open_id。那一份交出：App ID、App Secret、Encrypt Key、Verification Token、bot open_id。事件请求地址先不要保存。
4. 回到本文「登记一条绑定」，把上面的值写进 D1。健康检查里这条绑定变为 `configured_unverified` 之后，再回到飞书说明保存请求地址。
5. 「打开真实收发」单独做，而且只在用户明确说可以之后、只对这次新建的脚本做。

密钥只记名字和放在哪一列。不要把值写进仓库、`wrangler.toml`、日志或回复里。

## 前置条件

- 这个 Grok Bot 已经接上 Cloudflare 连接器，连接的是用户自己的 Cloudflare 账号。
- Bot 能读到本仓库，并且它的电脑上能运行 Node.js。在 `worker/` 里执行 `npm ci`。装不上就停，不要手写一份替代的 Worker。
- 用户要有一个新的脚本名和一个新的 D1 库名。脚本名符合 `^[a-z0-9_][a-z0-9-_]*$`。库名符合 `^[a-zA-Z0-9][a-zA-Z0-9_-]*$`。用户没指定时，两个名字都用 `feishu-grokbot-relay`。查询之后若这个名字已经存在，停下来问，不要覆盖。
- 不要使用 `worker/wrangler.toml` 里的 `name`，也不要把它的 `[vars]` 上传到新脚本。那份文件是一份已有部署的模板。

## Bot 要调用的 Cloudflare 能力

用已连接的 Cloudflare 连接器调用下面这些官方 API。连接器若是「先查 API 说明，再发请求」，就查到同一路径再调用。路径以下面列出的为准。某次调用返回 401 或 403 时，停在这一步，把错误里点名的权限告诉用户。不要改走 `wrangler deploy`。

| 步骤 | 方法 | 路径 |
| --- | --- | --- |
| 列出账号 | GET | `/accounts` |
| 看脚本在不在 | GET | `/accounts/{account_id}/workers/scripts/{script_name}/settings` |
| 第一次创建脚本 | PUT | `/accounts/{account_id}/workers/scripts/{script_name}` |
| 创建 D1 | POST | `/accounts/{account_id}/d1/database` |
| 执行一条 SQL | POST | `/accounts/{account_id}/d1/database/{database_id}/query` |
| 以后上传新版本 | POST | `/accounts/{account_id}/workers/scripts/{script_name}/versions?bindings_inherit=strict` |
| 把版本切到流量 | POST | `/accounts/{account_id}/workers/scripts/{script_name}/deployments` |
| 设置 Cron | PUT | `/accounts/{account_id}/workers/scripts/{script_name}/schedules` |
| 查看 workers.dev 子域 | GET | `/accounts/{account_id}/workers/subdomain` |
| 账号还没有子域时创建 | PUT | `/accounts/{account_id}/workers/subdomain` |
| 让这个脚本使用 workers.dev | POST | `/accounts/{account_id}/workers/scripts/{script_name}/subdomain` |

不要调用 `PATCH /accounts/{account_id}/workers/scripts/{script_name}/settings`。那个接口会碰到日志设置。不要 `wrangler deploy`，也不要 `wrangler d1 migrations apply --remote`。

`POST .../versions` 不能创建还没有的脚本。官方说明：[Deployment management](https://developers.cloudflare.com/workers/versions-and-deployments/deployment-management/)（第一次用 `wrangler versions upload` 会失败）。第一次创建用上面的 PUT。官方写明这个 PUT 会同时建立 version 和 deployment：[Infrastructure as Code](https://developers.cloudflare.com/workers/platform/infrastructure-as-code/)。

上传体是 `multipart/form-data`：一个 JSON `metadata`，加上 ES module 文件。文件的 Content-Type 用 `application/javascript+module`。`metadata.main_module` 必须等于这个文件在表单里的名字。绑定写法见[官方 metadata](https://developers.cloudflare.com/workers/configuration/multipart-upload-metadata/)：D1 是 `{ "type": "d1", "name": "RELAY_DB", "id": "<database_id>" }`，明文变量是 `{ "type": "plain_text", "name": "<名字>", "text": "<值>" }`。

## 第一次创建

### 1. 选定账号

`GET /accounts`。只有一个账号就用它的 `id`。多于一个就停下来问用户要哪一个，不要自己挑。

### 2. 确认脚本还不存在

`GET .../workers/scripts/{script_name}/settings`。

- 响应 `success: true`：脚本已经在。停。不要 PUT。这不是「以后更新」。问用户要一个新名字，或等用户明确说这就是他要更新的那一个脚本。
- 脚本不存在（请求失败，或 `success` 不是 true）：继续。

### 3. 创建 D1

`POST /accounts/{account_id}/d1/database`，请求体只有 `{ "name": "<库名>" }`。

从 `result.uuid` 记下 database id。不要把这个 id 写进 git。同名库已经存在就停，不要删掉重来，除非用户明确说可以删的是这次刚建、还是空的那一个。

### 4. 按顺序执行迁移

迁移文件在 `worker/migrations/`，从 `0001_relay_schema.sql` 到 `0011_binding_owner_challenge.sql`，按文件名顺序。

每个文件里用分号分开的语句，一次请求只发一条。去掉整行都是 `--` 注释的内容，不要把注释当 SQL。请求体是 `{ "sql": "<这一条语句>" }`，路径是 `POST .../d1/database/{database_id}/query`。

一条失败就停。不要 `DROP`，不要为了重试去删表。`ALTER` 报列已存在，说明这条已经加过，同样停下来说明是哪一条，不要继续后面的文件。

这些语句只建表和加列。不要在这一步 `INSERT` 任何绑定，也不要写入密钥。

### 5. 在本地打出脚本，不要上传

在 `worker/` 目录：

```bash
npm ci
npm run build
```

`npm run build` 是 `wrangler deploy --dry-run --outdir=dist-bundle`。它只在本地打包。如果这条命令真的去部署、或要求你确认部署，停。不要去掉 `--dry-run`。

上传 `worker/dist-bundle/` 里打出来的 JavaScript 模块。只有一个 `.js` 时，表单字段名和 `main_module` 都用这个文件名。有多个 `.js` 时，每个都作为一个模块上传，`main_module` 用 dry-run 输出里标明的入口。不要上传 `.map`、`wrangler.toml` 或 `node_modules`。

### 6. PUT 创建脚本

`PUT /accounts/{account_id}/workers/scripts/{script_name}`。

`metadata` 只包含这些字段：

- `main_module`：第 5 步的入口文件名
- `compatibility_date`：`2025-10-11`
- `compatibility_flags`：`["nodejs_compat"]`
- `bindings`：下面五条，不要多也不要少

```json
[
  { "type": "plain_text", "name": "RELAY_DRY_RUN", "text": "true" },
  { "type": "plain_text", "name": "RELAY_GROK_DISPATCH_LIVE", "text": "false" },
  { "type": "plain_text", "name": "RELAY_FEISHU_EGRESS_LIVE", "text": "false" },
  { "type": "plain_text", "name": "ENABLE_PILOT_SYNTHETIC_INGRESS", "text": "false" },
  { "type": "d1", "name": "RELAY_DB", "id": "<第 3 步的 database id>" }
]
```

不要在 metadata 里放 `logpush`、`observability`、`tail_consumers`。不要放 `PILOT_*`、`RELAY_BINDINGS_JSON`、`RELAY_LIVE_UNTIL_MS`、`RELAY_MCP_HTTP_BEARER`，也不要放任何 `secret_text`。

响应 `success: true` 才算脚本已创建，并且这次 PUT 已经带上 100% 的 deployment。失败就停。不要删掉脚本再试，先把错误原文里不含密钥的部分告诉用户。

仓库里的 `connector/deploy-worker.sh init` 会故意不绑定 `RELAY_DB`。新安装不要用那个脚本代替上面的 PUT。

### 7. 打开每分钟的 Cron

脚本存在之后：

`PUT .../workers/scripts/{script_name}/schedules`

请求体：

```json
[{ "cron": "* * * * *" }]
```

这是超时未回复时的扫尾，没有常驻进程。响应成功且结果里有这一条 cron 才算完成。失败就停：脚本已经在，但五分钟后的那句提醒不会跑。不要改用 `wrangler deploy` 去补 cron。

### 8. 打开 workers.dev

`GET /accounts/{account_id}/workers/subdomain`。

- 已有子域：记下 `subdomain`，不要再 PUT 一个新的。
- 没有子域：停下来问用户要一个子域标签，然后 `PUT /accounts/{account_id}/workers/subdomain`，请求体 `{ "subdomain": "<用户给的标签>" }`。不要自己编一个去覆盖。

然后：

`POST .../workers/scripts/{script_name}/subdomain`

请求体：`{ "enabled": true, "previews_enabled": false }`。

公网源站是 `https://<脚本名>.<subdomain>.workers.dev`。把这个源站交给下一份说明。自定义域名不在这份说明里。

### 9. 第一次创建的健康检查

`GET https://<源站>/healthz`，不带 Authorization。

下面同时成立，第一次创建才算成功：

- HTTP 200，JSON 里 `ok` 为 true，`runtime` 为 `cloudflare-workers`
- `masterDryRun` 为 true
- `grok_dispatch_live` 为 false
- `feishu_egress_live` 为 false
- `pilot_synthetic_ingress_enabled` 为 false

这时还没有用户自己的绑定。`feishu_bindings` 里会有一条代码自带的回退绑定，`feishu_crypto_ingress.status` 为 `fail_closed`，`blockers` 里是 `PILOT_*` 那几个名字。这是预期结果。那条绑定的 id 写在 `worker/src/relay/direct-target.ts` 的 `PILOT_DIRECT_BINDING_ID`。不要给它补密钥，也不要把它当成用户的绑定。顶层的 `feishu_crypto_ingress` 描述的是加载顺序里的第一条，所以也会是 `fail_closed`。`live_feishu_verified` 始终是 false。`live_window_open: true` 只是旧字段，不控制开关。

健康检查不是 200，或四个开关不是上面的值：停。不要为了让它变绿去加 Secret 或打开开关。

## 登记一条绑定

做这一节之前，例程说明和飞书说明必须已经交出下面的值。值只放进这次 D1 请求的参数，不要写进文件，也不要在回复里重复。

| 值 | 放在 |
| --- | --- |
| 用户自定的 `binding_id` | 列 `binding_id`，并出现在事件路径里 |
| 这个 Grok Bot 的 id（UUID） | 列 `grok_bot_id` |
| 飞书 App ID（`cli_` 开头） | 列 `feishu_app_id` |
| `https://open.feishu.cn` 或 `https://open.larksuite.com` | 列 `feishu_domain` |
| 机器人 open_id（`ou_` 开头） | 列 `bot_open_id` |
| App Secret | 列 `app_secret` |
| Encrypt Key | 列 `encrypt_key` |
| Verification Token | 列 `verification_token` |
| 例程 webhook URL（必须是 `https`，不能带账号密码） | 列 `grok_webhook_url` |
| 例程 webhook Bearer | 列 `grok_webhook_bearer` |
| 这条绑定自己的 MCP Bearer（至少 16 个字符） | 列 `mcp_http_bearer`，并已填进自定义连接器的请求头 |

`binding_id` 符合 `^[a-z0-9][a-z0-9-]{0,63}$`。它不能等于 `PILOT_DIRECT_BINDING_ID`。等于的话这一行不会盖过那条回退绑定，停下来另要一个 id。不要从 `worker/wrangler.toml` 抄 Bot id 或应用 id。

Encrypt Key 和 Verification Token 短于 8 个字符时，这条路由保持失败关闭。MCP Bearer 短于 16 个字符时不当作凭证。

不要创建 Worker Secret `RELAY_MCP_HTTP_BEARER`。代码里这个 Secret 若存在，只认回退绑定那一个 id，不会认用户这一行。用户连接器里的 Bearer 必须是 `mcp_http_bearer` 这一列，并且不要设成和那个 Worker Secret 相同的值。

`group_response` 这一列表结构要求有值。写入 `mention`。运行时不读它来决定要不要回复群里的每一条消息。不要写成 `all`。

`*_env` 五列都写 SQL `NULL`。密钥在明文列里，不为这条绑定再执行 `wrangler secret put`。

用查询 API 发两条语句。密钥放在 `params` 里，每一项都是字符串（毫秒时间也写成十进制字符串）。不要把值拼进会打印出来的 SQL。

第一条，`INSERT`：

```sql
INSERT INTO binding_settings (
  binding_id, grok_bot_id, feishu_app_id, feishu_domain, bot_open_id,
  app_secret_env, encrypt_key_env, verification_token_env,
  grok_webhook_url_env, grok_webhook_bearer_env,
  group_response, created_at_ms, updated_at_ms,
  app_secret, encrypt_key, verification_token, grok_webhook_url, grok_webhook_bearer
) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, 'mention', ?, ?, ?, ?, ?, ?, ?)
```

`params` 顺序：binding_id、grok_bot_id、feishu_app_id、feishu_domain、bot_open_id、当前毫秒时间、同一个毫秒时间、app_secret、encrypt_key、verification_token、grok_webhook_url、grok_webhook_bearer。

第二条：

```sql
UPDATE binding_settings
SET mcp_http_bearer = ?, updated_at_ms = ?
WHERE binding_id = ?
```

唯一约束冲突就停。不要改成覆盖已有行，除非用户明确说要更新的是刚才插入、插错了的那一行。

然后再 `GET /healthz`。在 `feishu_bindings` 里找到用户的 `binding_id`，下面同时成立才算登记成功：

- `feishu_crypto_ingress.status` 为 `configured_unverified`
- `feishu_crypto_ingress.blockers` 为 `[]`
- `feishu_app_secret_present` 为 true
- `live_feishu_verified` 仍是 false

回退绑定那一条可以继续是 `fail_closed`。顶层 `feishu_crypto_ingress` 也可以继续是 `fail_closed`。不要用顶层字段判断用户这条绑定。

用户的 `binding_id` 不在数组里：停。常见原因是 id 或飞书 app id 和回退绑定撞了，或设置了无效的 `RELAY_BINDINGS_JSON`（无效时中转不读这张表）。不要打印密钥去排查。

登记成功之后，回到飞书说明保存请求地址：`https://<源站>/feishu/<binding_id>/events`。

## 以后更新

这一节只用于已经存在的脚本。`GET .../settings` 不是 `success: true` 时，停，回到「第一次创建」。不要对不存在的脚本调用 `POST .../versions`。

1. 再执行一次「在本地打出脚本」。
2. `GET .../settings`，记下 `result.bindings` 里每一个 `name`。一个都不要漏。
3. `POST .../versions?bindings_inherit=strict`。metadata 里每个已有名字一条 `{ "type": "inherit", "name": "<该名字>" }`，再加上新的模块。不要写 `observability` 或 `logpush`。不要在 bindings 里放密钥的值。查询参数 `bindings_inherit=strict` 的意思是：某个 `inherit` 名字对不上最近一次上传的版本时，这次上传失败（错误 10057），而不是悄悄丢掉绑定。
4. 从上传响应取出 `result.id` 作为 version id。
5. `POST .../deployments`，请求体：

```json
{
  "strategy": "percentage",
  "versions": [{ "version_id": "<上一步的 id>", "percentage": 100 }]
}
```

6. 再请求一次 `GET /healthz`。四个开关应与更新前一致，除非用户正在做下一节。

这次更新不是 `wrangler deploy`。`connector/deploy-worker.sh pilot-update` 做的是同一条 versions 路径；Bot 用连接器直接调用上面的 API 即可。不要对不是这次新建、用户也没有点名要更新的脚本执行更新。

## 打开真实收发

默认四个开关保持关闭：飞书可以把网址校验打进来，但中转不会把消息派发给例程，也不会向飞书发消息。代码在 `RELAY_DRY_RUN=true` 时会强制关掉派发和出站，所以三个值要在同一次版本里一起改。

只在下面全部成立时才做，否则停：

- 用户明确说要打开这次新建脚本的真实收发
- 脚本是这次「第一次创建」建出来的
- 用户那条绑定已经是 `configured_unverified`
- 飞书后台保存请求地址已经成功

用「以后更新」的上传方式，继承每一个已有绑定，并把这三个明文改成：

- `RELAY_DRY_RUN` = `false`
- `RELAY_GROK_DISPATCH_LIVE` = `true`
- `RELAY_FEISHU_EGRESS_LIVE` = `true`

`ENABLE_PILOT_SYNTHETIC_INGRESS` 保持 `false`。不要为了改开关去 PATCH script-settings。

切流之后 `GET /healthz` 应是 `masterDryRun` false、`grok_dispatch_live` true、`feishu_egress_live` true、`pilot_synthetic_ingress_enabled` false。用户绑定仍是 `configured_unverified`，`live_feishu_verified` 仍是 false。飞书是否真的收到回复，以飞书会话为准，健康检查不会变成「已验证」。

## 失败时停在哪里

| 现象 | 停在 | 不要接着做 |
| --- | --- | --- |
| 连接器 401/403 | 报出错误里的权限名 | 不要换 `wrangler deploy` |
| 脚本已经存在 | 第一次创建的第 2 步 | 不要 PUT 覆盖 |
| `npm run build` 要真的部署 | 打包这一步 | 不要去掉 `--dry-run` |
| PUT 失败 | 脚本创建 | 不要删脚本重试，除非用户确认删的是这次失败的新脚本 |
| 迁移中途 SQL 失败 | 失败的那一条语句 | 不要 DROP，不要跳过后面的文件 |
| Cron 或 workers.dev 失败 | 对应的那一次 API | 健康检查不会代表这两步已完成 |
| `/healthz` 不是 200，或四个开关不对 | 第一次创建的检查 | 不要打开开关 |
| 用户绑定不在 `feishu_bindings` 里，或仍是 `fail_closed` | 登记绑定 | 不要保存飞书请求地址，不要打开真实收发 |
| 用户没有明确说打开真实收发 | 上一节之前 | 不要改那四个开关 |

## 这份说明没有代替真实跑通的部分

写这份说明时没有对任何账号执行上述 API。第一次 PUT 不发送 `logpush` 和 `observability`；新脚本上平台自己的默认值，要以那一次 PUT 的响应为准，不要事后 PATCH script-settings 去改日志。自定义域名、以及「让机器人响应群里每一条消息」，都不在这份说明里。
