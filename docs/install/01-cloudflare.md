# 部署 Cloudflare 中转

这份给已经接好 Cloudflare 连接器的 Grok Bot 按步骤执行。人先在这个 Bot 里接上 Cloudflare 连接器，然后把本仓库和这份说明交给它。本文不部署现有的中转，也不改别人账号里已经在跑的脚本。

中转是一个 Cloudflare Worker 加一个 D1。飞书事件进 `POST /feishu/<binding_id>/events`，Grok Bot 从 `POST /mcp` 回信。一条绑定是一个飞书应用机器人对一个既有 Grok Bot。路由在中转里完成。

## 和另外两份说明的交接

按这个顺序做。

1. 做完本文的「第一次创建」。这时还没有飞书密钥，也没有例程地址。记下 Cloudflare 账号、Worker 脚本名、D1 的 database id，以及公网源站 `https://<用户指定的自定义主机名>`。这个主机名必须是该 Cloudflare 账号里已经有的域名，飞书服务器要访问得到。`*.workers.dev` 不能当作这个源站，也不能填进飞书的事件请求地址。
2. 按 [02-grok-webhook-routine.md](02-grok-webhook-routine.md) 建 webhook 例程并添加自定义 MCP 连接器。那一份交出：例程的 webhook URL、例程的 webhook Bearer、这条绑定自己的 MCP Bearer。
3. 按 [03-feishu-bot.md](03-feishu-bot.md) 创建飞书应用，发布后取机器人 open_id。那一份交出：App ID、App Secret、Encrypt Key、Verification Token、bot open_id。事件请求地址先不要保存。
4. 回到本文「登记一条绑定」，把上面的值写进 D1。`binding_id` 在这一步写入之前就要选定，规则见该节；选定不等于已经插入。健康检查里这条绑定变为 `configured_unverified` 之后，再回到飞书说明保存请求地址。
5. 「打开真实收发」单独做，而且只在用户明确说可以之后、只对这次新建的脚本做。

已经在跑的脚本不要走「第一次创建」。换代码见文末「已有线上 Worker 升级」。

密钥只记名字和放在哪一列。不要把值写进仓库、`wrangler.toml`、日志或回复里。

## 前置条件

- 这个 Grok Bot 已经接上 Cloudflare 连接器，连接的是用户自己的 Cloudflare 账号。
- Bot 能读到本仓库，并且它的电脑上能运行 Node.js。在 `worker/` 里执行 `npm ci`。装不上就停，不要手写一份替代的 Worker。
- 用户要有一个新的脚本名和一个新的 D1 库名。脚本名符合 `^[a-z0-9_][a-z0-9-_]*$`。库名符合 `^[a-zA-Z0-9][a-zA-Z0-9_-]*$`。用户没指定时，两个名字都用 `feishu-grokbot-relay`。查询之后若这个名字已经存在，停下来问，不要覆盖。
- 不要使用 `worker/wrangler.toml` 里的 `name`，也不要把它的 `[vars]` 上传到新脚本。那份文件是一份已有部署的模板。
- 用户的 Cloudflare 账号里要已经有一个状态为 `active` 的域名（zone），并且用户指定这个域名本身或它下面的一台主机名，作为飞书回调和后续说明里的公网源站。账号里没有这样的域名时，停下来告诉用户：需要一个已经接入这个 Cloudflare 账号、且飞书能访问的域名。不要改用 `workers.dev`，也不要替用户注册或购买域名。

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
| 确认域名已在账号里 | GET | `/zones?account.id={account_id}&name={zone 名}&status=active` |
| 把自定义主机名绑到这个脚本 | PUT | `/accounts/{account_id}/workers/domains` |
| 查看这个主机名是否已经绑过 | GET | `/accounts/{account_id}/workers/domains?hostname={主机名}` |
| 可选：查看 workers.dev 子域 | GET | `/accounts/{account_id}/workers/subdomain` |
| 可选：让这个脚本使用 workers.dev | POST | `/accounts/{account_id}/workers/scripts/{script_name}/subdomain` |

不要调用 `PATCH /accounts/{account_id}/workers/scripts/{script_name}/settings`。那个接口会碰到日志设置。不要 `wrangler deploy`，也不要 `wrangler d1 migrations apply --remote`。

`POST .../versions` 不能创建还没有的脚本。官方说明：[Deployment management](https://developers.cloudflare.com/workers/versions-and-deployments/deployment-management/)（第一次用 `wrangler versions upload` 会失败）。第一次创建用上面的 PUT。官方写明这个 PUT 会同时建立 version 和 deployment：[Infrastructure as Code](https://developers.cloudflare.com/workers/platform/infrastructure-as-code/)。

上传体是 `multipart/form-data`：一个 JSON `metadata`，加上 ES module 文件。文件的 Content-Type 用 `application/javascript+module`。`metadata.main_module` 必须等于这个文件在表单里的名字。绑定写法见[官方 metadata](https://developers.cloudflare.com/workers/configuration/multipart-upload-metadata/)：D1 是 `{ "type": "d1", "name": "RELAY_DB", "id": "<database_id>" }`，明文变量是 `{ "type": "plain_text", "name": "<名字>", "text": "<值>" }`。

## 第一次创建

### 1. 选定账号

`GET /accounts`。只有一个账号就用它的 `id`。多于一个就停下来问用户要哪一个，不要自己挑。

### 2. 确认脚本还不存在

`GET .../workers/scripts/{script_name}/settings`。

- 响应 `success: true`：脚本已经在。停。不要 PUT。这不是「已有线上 Worker 升级」。问用户要一个新名字，或等用户明确说这就是他要更新的那一个脚本。
- 脚本不存在（请求失败，或 `success` 不是 true）：继续。

### 3. 创建 D1

`POST /accounts/{account_id}/d1/database`，请求体只有 `{ "name": "<库名>" }`。

从 `result.uuid` 记下 database id。不要把这个 id 写进 git。同名库已经存在就停，不要删掉重来，除非用户明确说可以删的是这次刚建、还是空的那一个。

### 4. 按顺序执行迁移

迁移文件在 `worker/migrations/`，按文件名顺序执行到最新的 `0013_inbound_images.sql`。不要停在更早的编号。顺序是：

1. `0001_relay_schema.sql`
2. `0002_placeholder_message.sql`
3. `0003_thinking_reaction.sql`
4. `0004_direct_targets.sql`
5. `0005_status_notice.sql`（超时未回复扫尾要这张表）
6. `0006_binding_settings.sql`
7. `0007_binding_secret_ciphertext.sql`
8. `0008_binding_plain_secrets.sql`
9. `0009_binding_mcp_bearer.sql`
10. `0010_binding_owner.sql`
11. `0011_binding_owner_challenge.sql`
12. `0012_tasklist_patrol_snapshot.sql`（小时级清单巡检的快照表 `tasklist_patrol_snapshot`）
13. `0013_inbound_images.sql`（给 `capabilities` 增加 `inbound_images` 列，保存本轮入站图片引用。不把 `message_id` 或 `image_key` 派发给 Bot）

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

不要在 metadata 里放 `logpush`、`observability`、`tail_consumers`。不要放 `PILOT_*`、`RELAY_BINDINGS_JSON`、`RELAY_LIVE_UNTIL_MS`、`RELAY_MCP_HTTP_BEARER`、`RELAY_CAPABILITY_TTL_MS`，也不要放任何 `secret_text`。

`RELAY_CAPABILITY_TTL_MS` 不写入这次创建。变量不存在时，代码默认是 `7200000`（2 小时）。不要把它写成 `900000`。

响应 `success: true` 才算脚本已创建，并且这次 PUT 已经带上 100% 的 deployment。失败就停。不要删掉脚本再试，先把错误原文里不含密钥的部分告诉用户。

仓库里的 `connector/deploy-worker.sh init` 会故意不绑定 `RELAY_DB`。新安装不要用那个脚本代替上面的 PUT。

### 7. 打开两条 Cron

脚本存在之后：

`PUT .../workers/scripts/{script_name}/schedules`

请求体一次写上两条。这个 PUT 会替换该脚本的全部 Cron，不要只写其中一条：

```json
[
  { "cron": "* * * * *" },
  { "cron": "0 * * * *" }
]
```

| Cron | 作用 |
| --- | --- |
| `* * * * *` | 每分钟扫一次超时未回复。飞书入站叫醒之后大约五分钟仍没有回复、也没有 `feishu_skip_reply` 时，补一句提醒。没有常驻进程 |
| `0 * * * *` | 全天每小时整点（0 分，24 小时）跑任务清单巡检。纯代码用各绑定自己的 `tenant_access_token` 发现可见清单，和 D1 `tasklist_patrol_snapshot` 比对。没有变化不推送。这一条也会顺带再扫一次超时提醒 |

然后 `GET` 同一个 `.../schedules` 路径。响应里两条 cron 字符串都在，才算完成。少了 `0 * * * *`，清单巡检不会跑。少了 `* * * * *`，五分钟提醒只在整点顺带跑到。失败就停。不要改用 `wrangler deploy` 去补 cron。`worker/wrangler.toml` 里的 `[triggers]` 只是仓库模板，上传新脚本时不会自动带上，必须走这个 schedules 接口。

### 8. 绑到自定义域名

飞书事件地址和交给另外两份说明的公网源站，都用这一步得到的 `https://<主机名>`。不要用 `*.workers.dev`。2026-11-21 的实测里，飞书把事件打到 `workers.dev` 会超时，不能当作飞书回调。

先向用户要主机名，例如 `relay.example.com`。用户没给就先 `GET /zones?account.id={account_id}&status=active&per_page=50`。

- `result` 是空的：停。告诉用户需要一个已经接入这个 Cloudflare 账号、且飞书能访问的域名。不要创建 zone，不要购买域名，不要改用 `workers.dev`。
- 有 zone：把 zone 的 `name` 告诉用户，请用户指定要绑的主机名。不要自己选顶点域名，那会让整站都进这个 Worker。

用户给了主机名之后，确认它落在这个账号的一个 active zone 上。从主机名本身开始，逐级去掉最左边的一段，对每一级调用：

`GET /zones?account.id={account_id}&name={这一级}&status=active`

用命中的最长那一级。它的 `result[0].id` 是 `zone_id`，`result[0].name` 是 zone 名，`result[0].status` 必须是 `active`。一级都没命中：停。这个主机名不在本账号的 active zone 里。不要注册新域名，不要改用 `workers.dev`。

再查这个主机名有没有被别的 Worker 占用：

`GET /accounts/{account_id}/workers/domains?hostname={主机名}`

已有记录且 `service` 不是这次的脚本名：停，不要改掉别人的绑定。`service` 已是这次的脚本名且 `enabled` 为 true：不用再 PUT，直接做健康检查。

否则在脚本已经创建之后：

`PUT /accounts/{account_id}/workers/domains`

请求体只写这几项。`id`、`cert_id`、`environment` 是响应里的只读字段，不要放进请求：

```json
{
  "hostname": "<用户指定的主机名>",
  "service": "<这次的脚本名>",
  "zone_id": "<上一步的 zone id>",
  "zone_name": "<上一步的 zone 名>",
  "enabled": true,
  "previews_enabled": false
}
```

官方说明：账号里要已有 active zone，Worker 已存在；绑上之后由 Cloudflare 写 DNS 并签发证书，主机名上已有 CNAME 时会失败。[Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)。接口是 [Attach Worker Domain](https://developers.cloudflare.com/api/resources/workers/subresources/domains/methods/update/)。

响应 `success: true`，且 `result.hostname` 等于用户指定的主机名，才算绑上。失败就停，把不含密钥的错误告诉用户。不要删用户原有的 DNS 记录来重试，也不要改用 `workers.dev`。

公网源站是 `https://<主机名>`。后面的说明、飞书事件地址、自定义 MCP 的 Server URL，都用这个源站。

### 9. 用自定义域名做健康检查

`GET https://<主机名>/healthz`，不带 Authorization。不要对 `workers.dev` 做这次判断。

下面同时成立，第一次创建才算成功：

- HTTP 200，JSON 里 `ok` 为 true，`runtime` 为 `cloudflare-workers`
- `masterDryRun` 为 true
- `grok_dispatch_live` 为 false
- `feishu_egress_live` 为 false
- `pilot_synthetic_ingress_enabled` 为 false

这时还没有用户自己的绑定。`feishu_bindings` 里会有一条代码自带的回退绑定，`feishu_crypto_ingress.status` 为 `fail_closed`，`blockers` 里是 `PILOT_*` 那几个名字。这是预期结果。那条绑定的 id 写在 `worker/src/relay/direct-target.ts` 的 `PILOT_DIRECT_BINDING_ID`。不要给它补密钥，也不要把它当成用户的绑定。顶层的 `feishu_crypto_ingress` 描述的是加载顺序里的第一条，所以也会是 `fail_closed`。`live_feishu_verified` 始终是 false。`live_window_open: true` 只是旧字段，不控制开关。

健康检查不是 200，或四个开关不是上面的值：停。证书刚签发时这次 GET 可能还失败；失败就停在这一步，不要为了让它变绿去加 Secret、打开开关，或改用 `workers.dev` 充当飞书地址。

### 10. 可选：用 workers.dev 看脚本是否起来

这一步不做也可以。它只回答「Worker 进程是否已在 `workers.dev` 上响应」，不能当作飞书事件地址，也不能代替第 9 步的自定义域名检查。

先 `GET /accounts/{account_id}/workers/subdomain`。没有子域或这次调用失败就跳过，不要新建子域。已有子域时，可以 `POST /accounts/{account_id}/workers/scripts/{script_name}/subdomain`，请求体 `{ "enabled": true, "previews_enabled": false }`，然后 `GET https://<脚本名>.<子域>.workers.dev/healthz`。这次 GET 失败不影响第 9 步已经通过的安装。飞书请求地址仍然只用第 8 步的自定义主机名。

## 登记一条绑定

做这一节之前，例程说明和飞书说明必须已经交出下面的值。值只放进这次 D1 请求的参数，不要写进文件，也不要在回复里重复。

| 值 | 放在 |
| --- | --- |
| 用户自定的 `binding_id` | 列 `binding_id`，并出现在事件路径里 |
| 这个 Grok Bot 的 id，可空 | 列 `grok_bot_id`。见下面 |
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

`grok_bot_id` 是这个既有 Grok Bot 自己的 id，不是飞书的 App ID 或 open_id。列 `binding_settings.grok_bot_id` 可空。只有已经确知这个 UUID 时才写入；不知道就在 SQL 里写 `NULL`。有值时必须是 UUID，否则这一行在加载时会被判为无效。不要编一个 UUID，不要填空字符串，也不要从仓库里的模板抄。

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

知道 UUID 时，`params` 顺序是：binding_id、grok_bot_id、feishu_app_id、feishu_domain、bot_open_id、当前毫秒时间、同一个毫秒时间、app_secret、encrypt_key、verification_token、grok_webhook_url、grok_webhook_bearer。不知道 UUID 时，把 `VALUES` 里第二个 `?` 换成 SQL 的 `NULL`，`params` 里不要为它留位置。

第二条：

```sql
UPDATE binding_settings
SET mcp_http_bearer = ?, updated_at_ms = ?
WHERE binding_id = ?
```

唯一约束冲突就停。不要改成覆盖已有行，除非用户明确说要更新的是刚才插入、插错了的那一行。

然后再对自定义域名 `GET https://<主机名>/healthz`。在 `feishu_bindings` 里找到用户的 `binding_id`，下面同时成立才算登记成功：

- `feishu_crypto_ingress.status` 为 `configured_unverified`
- `feishu_crypto_ingress.blockers` 为 `[]`
- `feishu_app_secret_present` 为 true
- `live_feishu_verified` 仍是 false

回退绑定那一条可以继续是 `fail_closed`。顶层 `feishu_crypto_ingress` 也可以继续是 `fail_closed`。不要用顶层字段判断用户这条绑定。

用户的 `binding_id` 不在数组里：停。常见原因是 id 或飞书 app id 和回退绑定撞了，或设置了无效的 `RELAY_BINDINGS_JSON`（无效时中转不读这张表）。不要打印密钥去排查。

登记成功之后，回到飞书说明保存请求地址：`https://<自定义主机名>/feishu/<binding_id>/events`。不要把 `workers.dev` 填进这个地址。

## 已有线上 Worker 升级

这一节就是以后更新已经存在的脚本，包括把当前仓库的代码切到一条已经在跑的中转上。`GET .../settings` 不是 `success: true` 时，停，回到「第一次创建」。不要对不存在的脚本调用 `POST .../versions`。

必须走官方版本接口，不要用 `wrangler deploy`，也不要加 `--keep-vars`。Wrangler 在 versions 路径上会改 script-settings 里的日志设置。`--keep-vars` 只保留明文和 JSON 绑定，不管 observability 和 logpush。

1. 再执行一次「在本地打出脚本」。`npm run build` 必须仍带 `--dry-run`。
2. `GET .../settings`，记下 `result.bindings` 里每一个 `name`。一个都不要漏。只为了核对 `RELAY_CAPABILITY_TTL_MS` 这一项的 `text` 时，看它是不是下面说的旧值。不要把其他绑定的 `text` 写进日志或回复。
3. `POST .../versions?bindings_inherit=strict`。metadata 里，除了下一款的例外，每个已有名字一条 `{ "type": "inherit", "name": "<该名字>" }`，再加上新的模块。不要写 `observability` 或 `logpush`。不要在 bindings 里放密钥的值。查询参数 `bindings_inherit=strict` 的意思是：某个 `inherit` 名字对不上最近一次上传的版本时，这次上传失败（错误 10057），而不是悄悄丢掉绑定。
4. 从上传响应取出 `result.id` 作为 version id。
5. `POST .../deployments`，请求体：

```json
{
  "strategy": "percentage",
  "versions": [{ "version_id": "<上一步的 id>", "percentage": 100 }]
}
```

6. 再对同一个自定义主机名请求一次 `GET /healthz`。四个开关应与更新前一致，除非用户正在做下一节。
7. 确认 Cron。`GET .../schedules`。结果里必须同时有 `* * * * *` 和 `0 * * * *`。缺小时级那条时，用第 7 步「打开两条 Cron」的 PUT 把两条一起写上。不要只 PUT 一条，那会删掉另一条。不要用 `wrangler deploy` 补 cron。
8. 确认清单巡检的表。对已有 D1 发一条只读查询：`SELECT 1 FROM tasklist_patrol_snapshot LIMIT 1`。表不存在就按「按顺序执行迁移」的方式，只补 `worker/migrations/0012_tasklist_patrol_snapshot.sql` 里的两条语句（`CREATE TABLE` 和 `CREATE INDEX`），一次请求一条。表已经在就不要再执行。不要 DROP，不要改已有列，不要 `wrangler d1 migrations apply --remote`。
9. 确认入站图片列。对已有 D1 发一条只读查询：`SELECT inbound_images FROM capabilities LIMIT 1`。列不存在就按「按顺序执行迁移」的方式，只补 `worker/migrations/0013_inbound_images.sql` 里的那一条 `ALTER TABLE`。列已经在就不要再执行。不要 DROP，不要改已有列。

单任务实时事件不新增表。`capabilities.chat_kind` 多了一个值 `task`，`chat_id` 写成 `task:<task_guid>`。巡检差异的 capability 使用已有行，`chat_kind` 存成 `tasklist`。已有的 `p2p` 和 `group` 行保持原样。

代码切到线上之后，回到飞书说明补齐 17 项里缺的权限（至少含 `task:task:read`、`task:comment:read`、`task:attachment:read`、`task:tasklist:read`）和事件 `task.task.update_user_access_v2`，发布版本，再由对应 Bot 调用 `feishu_task_setup`。没有附件读取权限时任务仍会派发，附件栏写暂时无法读取。没有清单读取权限时，该机器人的巡检跳过。这一步不打开真实收发开关，除非用户本来就要打开，并按下一节做。不要为这次升级改现网开关。

`wrangler deploy` 会按本地 `wrangler.toml` 重写脚本。那份文件里的 `[vars]` 会盖掉生产开关，`database_id` 仍是占位符，`[observability] enabled = true` 也会改掉现网日志设置。`--keep-vars` 只保留明文和 JSON 绑定，不管 observability 和 logpush。Versions API 的 `bindings_inherit=strict` 只替换模块，绑定按名字继承，所以切流走那条路径。

`inherit` 会原样留下现网明文。代码里的 2 小时默认只在 `RELAY_CAPABILITY_TTL_MS` 这个变量不存在时生效。若第 2 步看到该明文仍是 `900000`，这一条不要 inherit，在同一次 metadata 里改成：

```json
{ "type": "plain_text", "name": "RELAY_CAPABILITY_TTL_MS", "text": "7200000" }
```

同一个名字不要既 inherit 又再写一条。名字不存在时不要补上 `900000`；缺省就是代码默认的 `7200000`。已经是 `7200000` 时，这一条照常 inherit。

`connector/deploy-worker.sh pilot-update` 会 inherit `GET /settings` 返回的每一个名字，不会把 `900000` 改成 `7200000`。现网仍是这个旧明文时，不要用该脚本完成这次切流，按上面的 API 自己写 metadata。现网没有这个名字，或已经是 `7200000` 时，该脚本走的是同一条 versions 路径。不要对不是这次新建、用户也没有点名要更新的脚本执行更新。

## 生产开关对实时事件和清单巡检

四个开关决定会不会真的打到飞书或叫醒例程。`RELAY_LIVE_UNTIL_MS` 即使还在绑定里，也不再关窗。健康检查里的 `live_window_open: true` 是旧字段，不控制流量。

| 开关 | 聊天入站和 `feishu.task` | 整点清单巡检 |
| --- | --- | --- |
| `RELAY_DRY_RUN=true` | 强制把派发和飞书出站都关掉，不管下面两个 live 写成什么 | 出站被强制关闭，巡检整段跳过：不读清单，不推送 |
| `RELAY_FEISHU_EGRESS_LIVE=false` | 不向飞书发消息、不加表情、不写任务评论 | 不读飞书清单。快照保持原样 |
| `RELAY_GROK_DISPATCH_LIVE=false` | 飞书事件可以进中转，但不会 POST 到例程 | 出站开着时仍会读清单并写快照。差异会被记成已通知，例程却不会跑。不要只开出站来预热巡检 |
| 三个都按下一节打开 | 单聊、群 @、任务实时事件会叫醒例程；回复和评论会发回飞书 | 有差异才 POST 一条 `feishu.tasklist_patrol`。没有差异不推送，例程不跑，不消耗模型 Token |
| `ENABLE_PILOT_SYNTHETIC_INGRESS` | 只控制合成入站路由。保持 `false` | 不参与巡检 |
| `RELAY_LIVE_UNTIL_MS` | 不门控 | 不门控。派发函数收到这个值也会忽略 |

巡检表还没建时，即使三个收发开关都开着，这一小时也会跳过并在日志里留下 `tasklist_patrol_store_unavailable`。先补 `0012`，再指望整点推送。

## 打开真实收发

默认四个开关保持关闭：飞书可以把网址校验打进来，但中转不会把消息派发给例程，也不会向飞书发消息，整点巡检也不会读清单。代码在 `RELAY_DRY_RUN=true` 时会强制关掉派发和出站，所以三个值要在同一次版本里一起改。不要只开 `RELAY_FEISHU_EGRESS_LIVE`。

只在下面全部成立时才做，否则停：

- 用户明确说要打开这次新建脚本的真实收发
- 脚本是这次「第一次创建」建出来的
- 用户那条绑定已经是 `configured_unverified`
- 飞书后台保存请求地址已经成功

用「已有线上 Worker 升级」的上传方式。除了下面这三个要改掉的明文，其余绑定 inherit。若 `RELAY_CAPABILITY_TTL_MS` 仍是 `900000`，这一条同时改成 `7200000`，不要 inherit 旧值。三个开关改成：

- `RELAY_DRY_RUN` = `false`
- `RELAY_GROK_DISPATCH_LIVE` = `true`
- `RELAY_FEISHU_EGRESS_LIVE` = `true`

`ENABLE_PILOT_SYNTHETIC_INGRESS` 保持 `false`。不要为了改开关去 PATCH script-settings。

切流之后，对同一个自定义主机名 `GET /healthz` 应是 `masterDryRun` false、`grok_dispatch_live` true、`feishu_egress_live` true、`pilot_synthetic_ingress_enabled` false。用户绑定仍是 `configured_unverified`，`live_feishu_verified` 仍是 false。飞书是否真的收到回复，以飞书会话为准，健康检查不会变成「已验证」。

## 失败时停在哪里

| 现象 | 停在 | 不要接着做 |
| --- | --- | --- |
| 连接器 401/403 | 报出错误里的权限名 | 不要换 `wrangler deploy` |
| 脚本已经存在 | 第一次创建的第 2 步 | 不要 PUT 覆盖 |
| `npm run build` 要真的部署 | 打包这一步 | 不要去掉 `--dry-run` |
| PUT 失败 | 脚本创建 | 不要删脚本重试，除非用户确认删的是这次失败的新脚本 |
| schedules 里缺少 `* * * * *` 或 `0 * * * *` | 第 7 步或升级的 Cron 确认 | 不要只 PUT 一条 cron，不要 `wrangler deploy` |
| 迁移中途 SQL 失败 | 失败的那一条语句 | 不要 DROP，不要跳过后面的文件 |
| 账号里没有 active zone，或主机名不属于其中 | 第 8 步 | 不要创建 zone，不要购买域名，不要改用 `workers.dev` |
| 主机名已绑在别的 Worker 上，或 PUT 域名失败 | 第 8 步 | 不要删用户原有 DNS，不要改用 `workers.dev` |
| 自定义域名上的 `/healthz` 不是 200，或四个开关不对 | 第 9 步 | 不要打开开关，不要改用 `workers.dev` 当飞书地址 |
| 可选的 `workers.dev` 检查失败 | 第 10 步可以跳过 | 不要因此改飞书事件地址 |
| 用户绑定不在 `feishu_bindings` 里，或仍是 `fail_closed` | 登记绑定 | 不要保存飞书请求地址，不要打开真实收发 |
| 用户没有明确说打开真实收发 | 上一节之前 | 不要改那四个开关 |
| 现网 `RELAY_CAPABILITY_TTL_MS` 仍是 `900000` | 已有线上 Worker 升级的第 3 步 | 不要 inherit 这一条，改成明文 `7200000`。不要 `wrangler deploy` |

## 这份说明没有代替真实跑通的部分

写这份说明时没有对任何账号执行上述 API。第一次 PUT 不发送 `logpush` 和 `observability`；新脚本上平台自己的默认值，要以那一次 PUT 的响应为准，不要事后 PATCH script-settings 去改日志。自定义域名绑上之后，证书和 DNS 由 Cloudflare 签发；这份说明不能代替飞书后台那一次网址校验。`workers.dev` 只可选来看 Worker 是否起来，不能当作飞书回调。「让机器人响应群里每一条消息」不在这份说明里。
