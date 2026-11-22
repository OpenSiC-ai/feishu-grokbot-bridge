# OpenSiC 飞书连接器手动安装包

这不是飞书开放平台的一键插件，也不是 Cursor 或 Grok 应用商店的安装清单。

查过的官方说明：

- 飞书企业自建应用要在开发者后台手工创建。事件订阅是在「开发配置 > 事件与回调」里把请求地址填成你的 Worker URL 再保存。每个应用只有一个请求地址。文档：[将事件发送至开发者服务器](https://open.feishu.cn/document/event-subscription-guide/event-subscriptions/event-subscription-configure-/choose-a-subscription-mode/send-notifications-to-developers-server?lang=zh-CN)。没有「上传这个 zip 就装好飞书应用」的接口。
- 既有 Grok Bot 的 MCP 地址和 Bearer、例程 webhook 地址和 Bearer，都要手工填。本包不调用 xAI 模型 API，也不能代替例程自己的记忆。
- Cloudflare 上传版本用 `POST /accounts/{account_id}/workers/scripts/{script_name}/versions?bindings_inherit=strict`。`observability` 和 `logpush` 不在这次上传里发。不要用 `wrangler deploy`。

## 名字和值分别放哪里

连接器 JSON 里不写任何 Secret 值。下面的名字是要创建的 Worker Secret 名。值只在你自己的终端里用 `npx wrangler secret put <名字>` 按提示输入。不要把值写进命令参数、shell 历史、连接器文件、`RELAY_BINDINGS_JSON` 或日志。本包的示例不提供这些值。

| 配置 | 连接器 JSON | 值录入 |
| --- | --- | --- |
| `binding_id`、`feishu_app_id`、`bot_open_id`、`feishu_domain`、`event_path`、`grok_bot_id` | 直接写在 JSON | 不是 Secret |
| `secret_env.*` | 只写 Secret 的名字 | 不要写值 |
| `RELAY_MCP_HTTP_BEARER` | 不写在连接器 JSON 里 | Worker Secret，并且和 Grok 的 MCP Bearer 是同一串 |
| `secret_env.grok_webhook_url` 指向的名字 | 只写名字，示例是 `PILOT_GROK_WEBHOOK_URL` | 既有例程的 webhook URL |
| `secret_env.grok_webhook_bearer` 指向的名字 | 只写名字，示例是 `PILOT_GROK_WEBHOOK_BEARER` | 该例程要求的 webhook Bearer |
| `secret_env.app_secret`、`encrypt_key`、`verification_token` | 只写名字 | 飞书后台对应的三项 |

两条 Bearer 不是同一个值，方向也相反。

1. `RELAY_MCP_HTTP_BEARER`：Grok 调用本 Worker。既有 Bot 的 MCP 连接 URL 填 `https://<你的域名>/mcp`，Bearer 填某一串。Worker Secret `RELAY_MCP_HTTP_BEARER` 必须是同一串。Worker 用它核对 `Authorization: Bearer`。
2. webhook Bearer：本 Worker 调用既有例程。例程给你的 webhook URL 放进该 binding 的 `secret_env.grok_webhook_url` 所写的名字。例程要求的 Bearer 放进 `secret_env.grok_webhook_bearer` 所写的名字。派发时 Worker 发送 `Authorization: Bearer <这个 Secret>`。它和 MCP Bearer 分开配。

## 从零配置

1. 在飞书开放平台创建企业自建应用，打开机器人。先只加 `im:message.p2p_msg:readonly` 和 `im:message.group_at_msg:readonly`。需要真正回信时再加 `im:message:send_as_bot`。不要加 `im:message.group_msg`。
2. 复制 `examples/two-bindings.connector.json`。按上一节改非 Secret 字段和 Secret 名字。同一个 Grok Bot id 可以出现在两条飞书入口上。两条的 `binding_id` 和 `feishu_app_id` 不能重复。文件里没有群 id 或线程 id。
3. 在本目录执行，确认离线检查通过：

```bash
node tools/validate-connector.mjs examples/two-bindings.connector.json
node tools/run-offline.mjs
node tools/isolate-turns.mjs
```

4. 创建 D1 并执行本包里的 schema。`tools/deploy-worker.sh init` 不会创建数据库、不会绑定 `RELAY_DB`、不会执行 SQL，也不会写入 Secret。库名由你定，不要把 database id 写进本包。

```bash
npx wrangler d1 create <你的库名>
npx wrangler d1 execute <你的库名> --remote --file=schema/0001_relay_schema.sql
```

schema 文件就是本包的 `schema/0001_relay_schema.sql`。然后在 Cloudflare 控制台把这个库绑到 Worker，绑定名必须是 `RELAY_DB`。

5. 用 `npx wrangler secret put <名字>` 写入 `RELAY_MCP_HTTP_BEARER`，以及连接器里每个 `secret_env` 指向的名字。命令会提示输入。不要把值放在命令后面。Grok MCP 连接里的 Bearer 与 `RELAY_MCP_HTTP_BEARER` 使用同一串。每个 binding 的 webhook URL 和 webhook Bearer 写入该 binding 自己的 Secret 名。
6. 新 Worker 先上传代码：`bash tools/deploy-worker.sh init worker/index.js`。没有 `CONFIRM_DEPLOY=yes` 时只做计划，不上传。`init` 只适合还没有任何绑定的新脚本，它只带四个安全默认值：`RELAY_DRY_RUN=true`，两个 live 开关和 synthetic 都是 false。已有绑定的 Worker 改用 `bash tools/deploy-worker.sh pilot-update worker/index.js`。试点更新继承 GET settings 里的每一个名字，包括已经绑上的 `RELAY_DB` 和 Secret，不会按写死的名单删除。可选明文只有 `RELAY_LIVE_UNTIL_MS` 和 `RELAY_BINDINGS_JSON`。不要把 Secret 值放进这两个变量。
7. 真正上传还要你自己的 `CLOUDFLARE_API_TOKEN` 和 `CLOUDFLARE_ACCOUNT_ID`。本包不带这些值，也不调用 `wrangler deploy`。
8. 把飞书请求地址设为 `https://<你的域名>/feishu/<binding_id>/events`。把既有 Bot 的 MCP 指到 `https://<你的域名>/mcp`，Bearer 用第 5 步那一串。
9. 真实派发和飞书出站默认关闭。要开窗口，必须另设还没到期的 13 位毫秒 `RELAY_LIVE_UNTIL_MS`。缺这个值不会发请求。

`isolate-turns.mjs` 用本包 schema 在本机 sqlite 上跑 `D1RelayStore` 和 Worker 的派发代码。它看到同一 Bot 的两个 binding 在不同群、线程和用户上的 webhook `prior_turns` 不串线，回复后的下一轮带回上下文，伪造 capability 会被拒绝。这不是远程 D1，不是 workerd 入口，也没有验证群 @ 过滤、真实 strict 上传、第二个真实 Bot，或 Grok 例程是否使用 `prior_turns`。mock 不能代替这些。

真实账号配置和飞书界面收信也不在这个离线包里。安装文件里的 `feishu_domain` 只能是 `https://open.feishu.cn` 或 `https://open.larksuite.com`。Worker 运行时另外接受带端口的 `http://127.0.0.1` 或 `localhost`，只给离线 mock 用。
