> 这是已有中转切流时的记录，不是新用户的安装步骤。新安装把绑定写进 D1 的做法见 [部署 Cloudflare 中转](install/01-cloudflare.md)。不要按本文去改现网。

# 绑定连接密钥进 D1（明文）

这份说明给切流时用。本次改动没有部署，没有对生产执行 D1 迁移，也没有写入第二条生产绑定。

连接密钥明文放在 `binding_settings` 的列里，中转直接读取。不要加密，不要主密钥，不要再跑封装脚本。不为每个 bot 新增 Worker Secret。

`binding_secret_ciphertext`（0007）已经在生产上，表是空的，没有写过密文，也没有配置过主密钥。这次不删这张表，运行时也不读它。不要补 `RELAY_BINDING_SECRETS_KEY`。

## 列

迁移 `worker/migrations/0008_binding_plain_secrets.sql` 在已有的 `binding_settings` 上增加五列，都可空：

- `app_secret`：飞书应用 App Secret
- `encrypt_key`：事件 Encrypt Key
- `verification_token`：事件 Verification Token
- `grok_webhook_url`：该绑定的 Grok webhook URL，必须是 `https`
- `grok_webhook_bearer`：该 webhook 的 Bearer

`binding_id`、`grok_bot_id`、`feishu_app_id`、`feishu_domain`、`bot_open_id`、`group_response` 仍是原来的非密文字段。`*_env` 列留空。某一行五列密钥都是空时，才回退去读这一行自己的 `*_env` 名字。`group_response` 仍只预留，入站不按它过滤。没有设置页或用户体系。绑定所有者不写在这张表里，按 binding_id 另存在 `binding_owner`，见 `docs/STAGE_FEISHU_CHAT_ZH.md`。

仓库、日志和本文都不放真实密钥。测试只用假数据。

## 加载顺序没有改

1. `RELAY_BINDINGS_JSON` 设了且有效：整份替换原来那一条 `PILOT_*`。无效 JSON 得到空列表，不读设置表。
2. 没设这份 JSON：仍是蒋思橙那一条，密钥仍来自现有 `PILOT_*` 环境 Secret。
3. `binding_settings` 里 binding id 和飞书 app id 都还没出现过的行才追加。已有 id 或 app id 保持原样，明文行不会盖掉蒋思橙。
4. 设置表不存在、是空的、或读失败：停在第 1–2 步。0008 还没加上这些列时，也按没有明文列来读，蒋思橙不受影响。

从设置表加载、并且这一行写了明文密钥的绑定，只用自己的列。缺 Encrypt Key、Verification Token 或机器人 open_id 时，这一条路由 503，不借用 `PILOT_FEISHU_ENCRYPT_KEY`、`PILOT_FEISHU_VERIFICATION_TOKEN`、`PILOT_FEISHU_BOT_OPEN_ID`，也不改用该行的 `*_env`。会话、派发、出站仍按 binding id 隔开。上限 2000 行。

## 切流时才加列

不要在这次代码验证之前做。不要 `wrangler deploy`（含 remote）。不要 `wrangler d1 migrations apply --remote`。不要改 observability、logpush、cron。不要删 0006 或 0007。

已有 Worker 换代码走 [部署说明](install/01-cloudflare.md) 的「已有线上 Worker 升级」：`POST .../versions?bindings_inherit=strict`，不要 `wrangler deploy`。`inherit` 会留下现网明文。若 `RELAY_CAPABILITY_TTL_MS` 仍是 `900000`，同一次上传改成 `7200000`。代码默认的 2 小时只在这个变量不存在时生效。`connector/deploy-worker.sh pilot-update` 不会改掉这个旧明文。

用 Cloudflare D1 的 HTTP query API，一次一条语句，和 0005、0006、0007 相同。

`POST /accounts/{account_id}/d1/database/{database_id}/query`

请求体是 `{ "sql": "<一条语句>" }`。按文件顺序各执行一次：

```sql
ALTER TABLE binding_settings ADD COLUMN app_secret TEXT;
ALTER TABLE binding_settings ADD COLUMN encrypt_key TEXT;
ALTER TABLE binding_settings ADD COLUMN verification_token TEXT;
ALTER TABLE binding_settings ADD COLUMN grok_webhook_url TEXT;
ALTER TABLE binding_settings ADD COLUMN grok_webhook_bearer TEXT;
```

已有行的新列是 NULL，蒋思橙那条不会因此改密钥。重复执行同一条 `ALTER` 会因列已存在而失败，不要为了重试去删表。

## 把一条绑定的密钥写进表

在 `worker/` 目录。五个密钥只用 `read -rs` 读进当前环境，不要写成 `export NAME=值`，也不要放在命令参数上。脚本会拒绝参数里的密钥，并且不会把参数值打到错误输出。

标准输出是一条 `INSERT`，里面是明文密钥。不要把这段输出提交进仓库，不要贴进日志或工单。用完 `unset`。脚本不连 D1，不部署。

```bash
cd worker
read -rs BINDING_APP_SECRET; export BINDING_APP_SECRET
read -rs BINDING_ENCRYPT_KEY; export BINDING_ENCRYPT_KEY
read -rs BINDING_VERIFICATION_TOKEN; export BINDING_VERIFICATION_TOKEN
read -rs BINDING_GROK_WEBHOOK_URL; export BINDING_GROK_WEBHOOK_URL
read -rs BINDING_GROK_WEBHOOK_BEARER; export BINDING_GROK_WEBHOOK_BEARER
npm run print-binding-secrets-sql -- \
  --binding-id example-second-binding \
  --grok-bot-id 22222222-2222-4222-8222-222222222222 \
  --feishu-app-id cli_exampleappid \
  --feishu-domain https://open.feishu.cn \
  --bot-open-id ou_examplebotopenid \
  --group-response mention
unset BINDING_APP_SECRET BINDING_ENCRYPT_KEY BINDING_VERIFICATION_TOKEN \
  BINDING_GROK_WEBHOOK_URL BINDING_GROK_WEBHOOK_BEARER
```

上面的 id、`cli_`、`ou_` 和 UUID 都是占位，不是现网应用，也不是要现在插入的第二条生产绑定。`group-response` 只能是 `mention` 或 `all`。

切流时把那一条 `INSERT` 作为一次 query API 调用。可以丢掉以 `--` 开头的注释。`binding_id` 或 `feishu_app_id` 已经存在时，唯一约束会拒绝，Worker 也不会用新行覆盖旧绑定。

飞书事件地址仍在开发者后台填 `https://<worker-host>/feishu/<binding_id>/events`。

这一行缺必要密钥时，只有它自己的事件路由返回 503。蒋思橙在表里没有会被加载的明文密钥时，继续用原来的环境 Secret。

## MCP Bearer 列（0009）

迁移 `worker/migrations/0009_binding_mcp_bearer.sql` 在 `binding_settings` 上增加可空列 `mcp_http_bearer`，并给非空值加唯一索引。这是该绑定调用 `/mcp` 的 Bearer，不是飞书密钥，也不是 Grok webhook Bearer。不要把它写成新的 Worker Secret。不要 `wrangler secret put` 一个新名字。蒋思橙继续只用现有的 `RELAY_MCP_HTTP_BEARER`，不要把那一串抄进这列，也不要改她的 `PILOT_*`。

0009 还没加上这一列时，读取会退回 0008 的明文列。已有连接密钥仍能加载，只是这条绑定还没有自己的 MCP 凭证。列是 NULL 或短于 16 个字符时，不当作凭证。和共用 Bearer 相同的值在鉴权时仍只代表 `pilot-jiang-sicheng`，不会让另一条绑定冒用。

这次没有对生产执行 0009。切流时用 D1 HTTP query API，一次一条语句。不要 `wrangler d1 migrations apply --remote`。

`POST /accounts/{account_id}/d1/database/{database_id}/query`

请求体是 `{ "sql": "<一条语句>" }`。按文件顺序各执行一次：

```sql
ALTER TABLE binding_settings ADD COLUMN mcp_http_bearer TEXT;
```

```sql
CREATE UNIQUE INDEX IF NOT EXISTS idx_binding_settings_mcp_bearer ON binding_settings(mcp_http_bearer);
```

已有行的新列是 NULL。重复执行 `ALTER` 会因列已存在而失败，不要为了重试去删表。

吴思春 `pilot-wu-sichun` 的行已经在表里。给她配 MCP 凭证是一条 `UPDATE`，不是再插一行，也不要新增 Worker Secret。在 `worker/` 目录把 Bearer 只读进环境变量，不要写在命令参数上。标准输出是一条 `UPDATE`，里面是明文。不要把这段输出提交进仓库，不要贴进日志或工单。用完 `unset`。脚本不连 D1，不部署。

```bash
cd worker
read -rs BINDING_MCP_HTTP_BEARER; export BINDING_MCP_HTTP_BEARER
npm run print-binding-mcp-bearer-sql -- \
  --binding-id pilot-wu-sichun
unset BINDING_MCP_HTTP_BEARER
```

切流时把那一条 `UPDATE` 作为一次 query API 调用。可以丢掉以 `--` 开头的注释。Bearer 至少 16 个字符，不能含控制字符，也不能和其他行重复。Grok 连接器的 Server URL 仍是 `https://<worker-host>/mcp`，Bearer 填这一列的值。共用的 `RELAY_MCP_HTTP_BEARER` 仍然只代表蒋思橙。

## 主动发信怎么出示这把钥匙

Grok 的自定义 MCP 连接器是账号级共用的。所有 Bot 调用 `/mcp` 时，请求头 `Authorization` 往往是同一串 Bearer。这串头仍然要能通过现有 MCP 鉴权，否则进不了工具。它不能再单独决定 `feishu_send_direct` 用哪一个飞书应用。

主动发信应在工具参数 `mcp_bearer` 里提交调用方自己的 MCP Bearer。只填自己的钥匙，不要复述，不要填别人的，不要加 `Bearer` 前缀。比较前去掉首尾空白。与 `RELAY_MCP_HTTP_BEARER` 相等则认为是蒋思橙 `pilot-jiang-sicheng`；否则按上面的规则精确匹配 `binding_settings.mcp_http_bearer`，命中后用该绑定的飞书应用发信，不再用请求头里那把钥匙选应用。省略 `mcp_bearer` 时才沿用请求头里的钥匙。填了但为空、短于 16 个字符、对不上任何绑定或同时命中多条时，这次失败关闭，错误码 `invalid_mcp_bearer`，不会退回请求头身份，响应里也不回显钥匙。不要用名字、Bot id、飞书 app id、app secret 或昵称认人。

`feishu_send_reply` 和 `feishu_skip_reply` 仍然只认 `relay_capability`，不看 `mcp_bearer`。

这把钥匙只保存在对应 Bot 自己的记忆或私聊里。不要写进仓库、连接器 JSON、日志、工单或 PR。蒋思橙的钥匙仍是 Worker Secret `RELAY_MCP_HTTP_BEARER`，不要为了这次认人把她迁进 `mcp_http_bearer` 列。

`GET /healthz` 的 `feishu_bindings` 按已加载绑定列出各自的入站就绪和 `feishu_app_secret_present`。顶层 `feishu_crypto_ingress` 仍是加载顺序里的第一份。响应里没有密钥、token 或 open_id 全文。
