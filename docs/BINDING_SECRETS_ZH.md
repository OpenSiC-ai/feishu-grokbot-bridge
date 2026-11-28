# 绑定连接密钥进 D1（密文）

这份说明给切流时用。本次改动没有部署，没有对生产执行 D1 迁移，也没有写入第二条生产绑定。

成百上千条绑定不能每人挂一组 Worker Secret（飞书 app secret、Encrypt Key、Verification Token、Grok webhook URL、webhook Bearer），也不能把这些明文写进 D1。Worker 只新增一把主密钥。每条绑定的连接密钥用这把密钥封装后，以密文放进表。

## 库里有什么

- `binding_settings`（`worker/migrations/0006_binding_settings.sql`）：绑定关系和非敏感字段。`binding_id`、`grok_bot_id`、`feishu_app_id`、`feishu_domain`、`bot_open_id`、`group_response`。`*_env` 列如果还写着，只表示 Worker Secret 的名字，不是值。新的规模化绑定把这五列留空。
- `binding_secret_ciphertext`（`worker/migrations/0007_binding_secret_ciphertext.sql`）：一行一个 `binding_id`，一列 `ciphertext`。值必须是 `v1.` 开头的封装密文。表约束会拒绝不像这种密文的字符串。明文密钥不能进这张表，也不能进仓库、测试夹具、日志或本文。

密文是 AES-256-GCM。随机 12 字节 IV。附加数据绑住 `binding_id`，所以不能把甲的密文挪到乙的行上再用。Worker 里解开后只放在内存里供这一条绑定使用。

`group_response` 仍只预留。入站仍按现在的群 @ 规则丢弃没点名的群消息。没有认主人、没有设置页、没有用户体系。

单表上限 2000 行。再多会整表拒绝，已加载的环境绑定保留。`RELAY_BINDINGS_JSON` 仍是小文档，不是这条规模路径。

## 加载顺序没有改

1. `RELAY_BINDINGS_JSON` 设了且 JSON 有效：整份替换原来那一条 `PILOT_*`。无效 JSON 得到空绑定列表，不读设置表。
2. 没设这份 JSON：仍是原来那一条 `PILOT_*`，密钥仍来自现有环境 Secret。
3. `binding_settings` 里 binding id 和飞书 app id 都还没出现过的行才追加。已有的 id 或 app id 保持原样，包括蒋思橙那一条。密文行不会盖掉它。
4. 设置表不存在、是空的、或读失败：停在第 1–2 步。密文表不存在或读失败：第 3 步里没有密文的行继续用自己的 `*_env` 名字到环境里取值。

从设置表加载、并且这一行有密文的绑定，只用解开后的那一份。主密钥缺失、主密钥不是 32 字节、密文损坏、或解开后缺 Encrypt Key / Verification Token / 机器人 open_id 时，这一条路由失败关闭（HTTP 503），不借用 `PILOT_FEISHU_ENCRYPT_KEY`、`PILOT_FEISHU_VERIFICATION_TOKEN`、`PILOT_FEISHU_BOT_OPEN_ID`，也不改用该行上残留的 `*_env`。没有密文的行才使用它自己的 `*_env`。会话、派发、出站仍按 binding id 隔开。

主密钥还没配置时，只要表里没有需要解开的密文，蒋思橙那条照旧工作。

## 切流时才做的两件事

不要在验证这次代码之前做。不要 `wrangler deploy`（含 remote）。不要 `wrangler d1 migrations apply --remote`。不要改 observability、logpush、cron。下面的 SQL 用 Cloudflare D1 的 HTTP query API，一次一条语句，和 0005、0006 同一方式。

`POST /accounts/{account_id}/d1/database/{database_id}/query`

请求体是 `{ "sql": "<一条语句>" }`。账号和 database id 用现网已有的值，不要写进仓库。

1. 若生产还没有 `binding_settings`，先逐条执行 `worker/migrations/0006_binding_settings.sql` 里的 `CREATE TABLE` 和 `CREATE UNIQUE INDEX`。
2. 再执行 `worker/migrations/0007_binding_secret_ciphertext.sql` 里那一条 `CREATE TABLE`。`IF NOT EXISTS`，重复执行不会改已有数据，也不会插入绑定。
3. 配置主密钥。只此一把，名字固定为 `RELAY_BINDING_SECRETS_KEY`。

```bash
openssl rand -base64 32
npx wrangler secret put RELAY_BINDING_SECRETS_KEY
```

`openssl` 打出的那一行就是密钥材料（32 字节的 base64）。在 `secret put` 的提示里粘贴。不要把它写进命令参数、shell 历史、`[vars]`、仓库或本文。不要为每个 bot 再 `secret put` 一组连接密钥。`pilot-update` 继承线上已经有的名字；主密钥要等这次 `secret put` 之后，下一次继承才会带上它。这次代码没有替生产执行 `secret put`。

现有 `PILOT_*` 和四个发送开关保持不动。空表不会改变蒋思橙那一条。

## 把一条绑定的密钥写进表

在 `worker/` 目录。五个连接密钥和主密钥只用 `read -rs` 读进当前环境，不要写成 `export NAME=值`（那会进历史）。读完立刻在脚本里使用，用完 `unset`。

```bash
cd worker
read -rs RELAY_BINDING_SECRETS_KEY; export RELAY_BINDING_SECRETS_KEY
read -rs BINDING_APP_SECRET; export BINDING_APP_SECRET
read -rs BINDING_ENCRYPT_KEY; export BINDING_ENCRYPT_KEY
read -rs BINDING_VERIFICATION_TOKEN; export BINDING_VERIFICATION_TOKEN
read -rs BINDING_GROK_WEBHOOK_URL; export BINDING_GROK_WEBHOOK_URL
read -rs BINDING_GROK_WEBHOOK_BEARER; export BINDING_GROK_WEBHOOK_BEARER
npm run seal-binding-secrets -- \
  --binding-id example-second-binding \
  --grok-bot-id 22222222-2222-4222-8222-222222222222 \
  --feishu-app-id cli_exampleappid \
  --feishu-domain https://open.feishu.cn \
  --bot-open-id ou_examplebotopenid \
  --group-response mention
unset RELAY_BINDING_SECRETS_KEY BINDING_APP_SECRET BINDING_ENCRYPT_KEY \
  BINDING_VERIFICATION_TOKEN BINDING_GROK_WEBHOOK_URL BINDING_GROK_WEBHOOK_BEARER
```

上面的 id、`cli_`、`ou_`、UUID 都是占位，不是现网应用，也不是要现在插入的第二条生产绑定。`group-response` 只能是 `mention` 或 `all`，本版不按它过滤。

脚本只往标准输出打 SQL：一条 `binding_settings` 的 `INSERT`（密钥列是 `NULL`），一条 `binding_secret_ciphertext` 的 `INSERT`（只有 `v1.` 密文）。标准输出里没有明文。不要把密钥放在命令行参数上；脚本会直接拒绝并退出。脚本不连 D1，不部署。

切流时把两条 `INSERT` 各作为一次 query API 调用。可以丢掉以 `--` 开头的注释行。先插入设置行，再插入密文行。`binding_id` 或 `feishu_app_id` 已经存在时，数据库唯一约束会拒绝，Worker 也不会用新行覆盖旧绑定。

飞书事件地址填 `https://<worker-host>/feishu/<binding_id>/events`。这一步仍在开发者后台手工保存。

写错主密钥或密文时，这一条绑定的事件路由返回 503，其它绑定不受影响。蒋思橙那条在表里没有属于它、且会被加载的密文时，继续用原来的环境 Secret。
