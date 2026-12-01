# OpenSiC 飞书连接器手动安装包

这不是飞书开放平台的一键插件，也不是 Cursor 或 Grok 应用商店的安装清单。

查过的官方说明：

- 飞书企业自建应用要在开发者后台手工创建。事件订阅是在「开发配置 > 事件与回调」里把请求地址填成你的 Worker URL 再保存。每个应用只有一个请求地址。文档：[将事件发送至开发者服务器](https://open.feishu.cn/document/event-subscription-guide/event-subscriptions/event-subscription-configure-/choose-a-subscription-mode/send-notifications-to-developers-server?lang=zh-CN)。没有「上传这个 zip 就装好飞书应用」的接口。
- 既有 Grok Bot 的 MCP 要在 Connect apps 里手工添加自定义连接器：类型 Remote HTTPS，Server URL 填这一个中继的 `https://<域名>/mcp`，Bearer 与 `RELAY_MCP_HTTP_BEARER` 相同。文档：[Use the computer and apps](https://docs.x.ai/grok-bot/computer-and-apps)。自己添加的自定义连接器没有分享链接：[Deep links](https://docs.x.ai/grok-bot/deep-links)。本包不是那个市场插件，也不能替用户点 Add plugin。
- 例程 webhook URL 和 webhook Bearer 由中继保存成 Secret 名。本包不调用 xAI 模型 API，也不能代替例程自己的记忆。
- 脚本还不存在时，不能用 `POST .../versions` 做第一次上传。官方写明第一次必须先有脚本，`wrangler versions upload` 会失败：[Deployment management](https://developers.cloudflare.com/workers/versions-and-deployments/deployment-management/)。本包不用 `wrangler deploy`，因为它会再 PATCH script-settings。稳定的首次创建是 `PUT /accounts/{account_id}/workers/scripts/{script_name}`，官方写明这会隐式创建 version 和 deployment：[Infrastructure as Code](https://developers.cloudflare.com/workers/platform/infrastructure-as-code/)。这次没有调用这个 API。PUT 的 metadata 不带 `observability` 和 `logpush`。平台在首次创建时的默认日志值，没有对真实账号验证。

## 名字和值分别放哪里

连接器 JSON 里不写任何 Secret 值。下面的名字是少量显式 `RELAY_BINDINGS_JSON` 要用的 Worker Secret 名。值只在你自己的终端里用 `npx wrangler secret put <名字>` 按提示输入。不要把值写进命令参数、shell 历史、连接器文件、`RELAY_BINDINGS_JSON` 或日志。本包的示例不提供这些值。中继要挂成百上千条绑定时，不要为每条绑定执行 `wrangler secret put`，也不要配置主密钥。连接密钥明文写入 D1 表 `binding_settings` 的列，见仓库 `docs/BINDING_SECRETS_ZH.md`。

| 配置 | 连接器 JSON | 值录入 |
| --- | --- | --- |
| `binding_id`、`feishu_app_id`、`bot_open_id`、`feishu_domain`、`event_path`、`grok_bot_id` | 直接写在 JSON | 不是 Secret |
| `secret_env.*` | 只写 Secret 的名字 | 不要写值 |
| `RELAY_MCP_HTTP_BEARER` | 不写在连接器 JSON 里 | Worker Secret，并且和 Grok 的 MCP Bearer 是同一串 |
| `secret_env.grok_webhook_url` 指向的名字 | 只写名字。模板里是 `REPLACE_GROK_WEBHOOK_URL_ONE`，用前必须换成你自己的 Secret 名 | 既有例程的 webhook URL |
| `secret_env.grok_webhook_bearer` 指向的名字 | 只写名字。模板里是 `REPLACE_GROK_WEBHOOK_BEARER_ONE`，用前必须换成你自己的 Secret 名 | 该例程要求的 webhook Bearer |
| `secret_env.app_secret`、`encrypt_key`、`verification_token` | 只写名字 | 飞书后台对应的三项 |

两条 Bearer 不是同一个值，方向也相反。

1. `RELAY_MCP_HTTP_BEARER`：Grok 调用本 Worker。既有 Bot 的 MCP 连接 URL 填 `https://<你的域名>/mcp`，Bearer 填某一串。Worker Secret `RELAY_MCP_HTTP_BEARER` 必须是同一串。Worker 用它核对 `Authorization: Bearer`。这条共用 Bearer 只代表蒋思橙 `pilot-jiang-sicheng`。第二条及以后的绑定仍把 MCP URL 填成同一个 `/mcp`，Bearer 用该绑定在 `binding_settings.mcp_http_bearer` 里的值，不要为它再执行 `wrangler secret put`。见 `docs/BINDING_SECRETS_ZH.md`。自定义连接器是账号共用的，请求头里的 Bearer 可能不是当前 Bot 的钥匙。主动发信 `feishu_send_direct` 还要在参数 `mcp_bearer` 里带上这个 Bot 自己的 MCP Bearer，只填自己的钥匙，不要复述，不要填别人的。绑定所有者的 `feishu_owner_code` 用同一套认人。正常的 Grok Bot 对话不经过飞书中转，未绑定也不要自动取码。仅当用户在这次对话里明确要求查询是否已绑定所有者，或明确要求发起或完成绑定流程时，才调用；原样把 `code` 告诉用户，请对方到这个机器人的飞书单聊只发送这 6 位数字，不要把验证码发到飞书。若返回 `still_valid`，重复同一组未过期的码，不要为了换一组再调用。未绑定的飞书入站会在派发信封的 `owner_bind` 里带同一件事：`show_code` 为 true 时把 `code` 只写给 Grok Bot 用户，不要写入 `feishu_send_reply` 或 `feishu_send_direct`；`already_notified` 为 true 时不要再展示，也不要调用 `feishu_owner_code`。更换所有者仍须用户明确要求，才传 `replace_owner=true`。派发信封的 `from_whom` 由中转填写：`open_id`、可选 `name`、`is_owner`。`is_owner` 为 true 时，把对方当作这个 Grok Bot 使用者在飞书里的分身；为 false 时按显示名当作另一个人，没有名字时也不要当作使用者。回答这个人时用他自己的飞书来回（`prior_turns` / `earlier_summary`），不要把其他人的飞书会话编进来。同时保持这个 Bot 已有的身份、项目职责和记忆，不要因为说话人不是所有者就丢掉项目角色。不要声称看到了 Grok Bot 原生私聊全文，也不要把那份私聊原文当成对同事可说的内容。回飞书时不要把 open_id 念出来。不要自己比对飞书 open_id。钥匙只保存在对应 Bot 自己的记忆或私聊里，不要写进本仓库。
2. webhook Bearer：本 Worker 调用既有例程。例程给你的 webhook URL 放进该 binding 的 `secret_env.grok_webhook_url` 所写的名字。例程要求的 Bearer 放进 `secret_env.grok_webhook_bearer` 所写的名字。派发时 Worker 发送 `Authorization: Bearer <这个 Secret>`。它和 MCP Bearer 分开配。

## 从零配置

顺序不能倒。脚本还不存在时，不能绑定 `RELAY_DB`，也不能 `wrangler secret put`。`node tools/run-offline.mjs` 会拒绝「先绑定或先写 Secret、后创建脚本」。

1. 在飞书开放平台创建企业自建应用，打开机器人。先只加 `im:message.p2p_msg:readonly` 和 `im:message.group_at_msg:readonly`。需要真正回信时再加 `im:message:send_as_bot`。回执表情 `Status_PrivateMessage` 再加普通权限 `im:message.reactions:write_only`（发送、删除消息表情回复）。回复图片再加 `im:resource:upload`。不要加 `im:message.group_msg`，也不要加更宽的 `im:message` 或 `im:resource`。这一步不碰 Cloudflare。
2. 终端用户只改 `examples/two-bindings.connector.json` 这种配对：`binding_id`、`grok_bot_id`、`feishu_app_id`、`bot_open_id` 和 `secret_env` 里的名字。同一个 Grok Bot id 可以出现在两条飞书入口上。两条的 `binding_id` 和 `feishu_app_id` 不能重复。文件里没有群 id、线程 id、账号或 D1。不要留着 `replace-`、`cli_replace`、`ou_replace`、`REPLACE_` 或 `00000000-0000-4000-8000-0000000000xx`。也不要填已有试点的 binding 或 Bot id，校验器会拒绝。中继运维另做第 4 步以后的 Worker 和 D1，终端用户不做。
3. 在本目录先做离线检查。模板本身必须失败；演练会另用一份已替换的配对通过。此时还没有 Worker 脚本：

```bash
node tools/validate-connector.mjs examples/two-bindings.connector.json
node tools/run-offline.mjs
node tools/isolate-turns.mjs
```

第一条命令对未替换模板应失败，并打印 `unreplaced_placeholder`。后两条应成功。

4. 创建脚本，并且保持发送开关全部关闭。没有 `CONFIRM_DEPLOY=yes` 时下面的命令只打印计划，不访问 API。计划是 `PUT /accounts/{account_id}/workers/scripts/{script_name}`，不是 versions 上传。metadata 只有四个明文：`RELAY_DRY_RUN=true`，`RELAY_GROK_DISPATCH_LIVE=false`，`RELAY_FEISHU_EGRESS_LIVE=false`，`ENABLE_PILOT_SYNTHETIC_INGRESS=false`。不包含 `RELAY_DB`，不包含 Secret，不包含 `observability` 或 `logpush`，也不 PATCH script-settings。

```bash
bash tools/deploy-worker.sh init worker/index.js
```

真正要创建时才在你自己的环境加 `CONFIRM_DEPLOY=yes`，并提供 `CLOUDFLARE_API_TOKEN` 和 `CLOUDFLARE_ACCOUNT_ID`。本包不带这些值，这次也没有执行。脚本若已经存在，init 会拒绝，避免覆盖。缺 D1 或 Secret 时 Worker 不会因此打开发送：这四个开关保持关闭，dry-run 和 live 关闭时本来就不发请求。

5. 脚本已经存在之后，再准备 D1 和 Secret。schema 在本包 `schema/0001_relay_schema.sql`。库名和 database id 由你定，不要写进本包。

```bash
npx wrangler d1 create <你的库名>
npx wrangler d1 execute <你的库名> --remote --file=schema/0001_relay_schema.sql
```

然后在 Cloudflare 控制台把这个库绑到已经存在的脚本上，绑定名必须是 `RELAY_DB`。对 D1 执行 SQL 本身不调用 Worker；绑定这个名字必须等脚本存在。

6. 仍然在脚本存在之后，用 `npx wrangler secret put <名字>` 写入 `RELAY_MCP_HTTP_BEARER`，以及连接器里每个 `secret_env` 指向的名字。命令会提示输入。不要把值放在命令后面。Grok MCP 连接里的 Bearer 与 `RELAY_MCP_HTTP_BEARER` 使用同一串。每个 binding 的 webhook URL 和 webhook Bearer 写入该 binding 自己的 Secret 名。
7. 以后改代码用 `bash tools/deploy-worker.sh pilot-update worker/index.js`。它 GET settings，再 `POST .../versions?bindings_inherit=strict`，继承每一个已有名字，包括 `RELAY_DB` 和 Secret。不要再用 init。可选明文只有 `RELAY_LIVE_UNTIL_MS` 和 `RELAY_BINDINGS_JSON`。不要把 Secret 值放进这两个变量。`RELAY_LIVE_UNTIL_MS` 是遗留项，Worker 不再用它门控。发送开关在你明确改掉之前保持第 4 步的关闭值。
8. 把飞书请求地址设为 `https://<你的域名>/feishu/<binding_id>/events`。把既有 Bot 的 MCP 指到 `https://<你的域名>/mcp`，Bearer 用第 6 步那一串。
9. 要开真实派发或飞书出站，把 `RELAY_DRY_RUN` 设为 `false`，并单独打开对应开关。时间窗口门控已移除；不必再设 `RELAY_LIVE_UNTIL_MS`，现网若仍写着该值也不会再据此关窗。

初始化没做完时不要打开这些开关。这次没有创建脚本，没有上传，没有读取 Secret。首次 PUT 的真实结果，包括平台默认日志，都还没验证。mock 不能代替那一次调用。

`isolate-turns.mjs` 用本包 schema 在本机 sqlite 上跑 `D1RelayStore` 和 Worker 的派发代码。它看到同一 Bot 的两个 binding 在不同群、线程和用户上的 webhook `prior_turns` 不串线，回复后的下一轮带回上下文，伪造 capability 会被拒绝。这不是远程 D1，不是 workerd 入口，也没有验证群 @ 过滤、真实 strict 上传、第二个真实 Bot，或 Grok 例程是否使用 `prior_turns`。mock 不能代替这些。

真实账号配置和飞书界面收信也不在这个离线包里。安装文件里的 `feishu_domain` 只能是 `https://open.feishu.cn` 或 `https://open.larksuite.com`。Worker 运行时另外接受带端口的 `http://127.0.0.1` 或 `localhost`，只给离线 mock 用。
