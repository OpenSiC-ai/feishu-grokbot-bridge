# 配对模板

这个目录不是飞书开放平台的插件，也不是 Grok 或 Cursor 应用商店里的安装清单。它不创建 webhook 例程，也不向 Grok 上传插件。

安装按仓库根目录的三份说明做：

1. [部署 Cloudflare 中转](../docs/install/01-cloudflare.md)
2. [配置 webhook 例程](../docs/install/02-grok-webhook-routine.md)
3. [配置飞书机器人](../docs/install/03-feishu-bot.md)

自定义 MCP 连接器是 Grok Bot 自带的：Connect apps 里选 Remote HTTPS，Server URL 填中转的 `https://<源站>/mcp`，请求头 `Authorization` 填这条绑定自己的 MCP Bearer。见 [Use the computer and apps](https://docs.grok.com/grok-bot/computer-and-apps)。自己添加的连接器没有分享链接，见 [Deep links](https://docs.grok.com/grok-bot/deep-links)。

## 这个目录里的文件

| 文件 | 作用 |
| --- | --- |
| `example.connector.json` | 未替换的配对占位。校验器必须拒绝它 |
| `schema.connector.schema.json` | 配对 JSON 的字段约束 |
| `validate-connector.mjs` | 拒绝占位符、拒绝把试点 binding 抄进新文件 |
| `deploy-worker.sh` | 给已经懂试点切流的人用的 API 脚本。新安装走上面第 1 份说明，不要用 `init` 代替那份说明 |
| `opensic-feishu-connector.plugin.json` | 标明 `not_a_platform_plugin`。它不是要安装的插件 |

配对 JSON 里只写 binding id、飞书 app id、bot open_id、域名，以及 Secret 的名字。不要写 Secret 的值。新绑定的密钥放在 D1 表 `binding_settings` 的明文列里，名字见 Cloudflare 安装说明，不为每一条绑定执行 `wrangler secret put`。

两条 Bearer 方向相反：

- MCP Bearer 放在 `binding_settings.mcp_http_bearer`，也放在自定义连接器的请求头里。Grok 用它调用中转的 `/mcp`。
- webhook Bearer 放在 `binding_settings.grok_webhook_bearer`。中转用它调用例程。

不要从 `worker/wrangler.toml` 或 `docs/history/` 里抄已有绑定的 id。

检查一份已经换成自己的 id、但仍然不含密钥值的配对文件：

```bash
node connector/validate-connector.mjs connector/example.connector.json
```

未替换的 `example.connector.json` 应失败，并提到 `unreplaced_placeholder`。这份检查不创建 Worker，也不连接 Cloudflare。

## 认人与群名

`/mcp` 上是 17 个工具：`feishu_send_reply`、`feishu_get_inbound_image`、`feishu_skip_reply`、`feishu_send_direct`、`feishu_owner_code`、`feishu_list_chats`、`feishu_task_get`、`feishu_task_list_comments`、`feishu_task_list_attachments`、`feishu_task_get_attachment`、`feishu_task_comment`、`feishu_task_complete`、`feishu_task_update`、`feishu_task_append_steps`、`feishu_task_setup`、`feishu_tasklist_list`、`feishu_tasklist_list_tasks`。`feishu_get_inbound_image` 只读，只认 `relay_capability` 和从 1 开始的 `image_index`，不消费 capability。

主动发信、绑定验证码和只读列群都在参数 `mcp_bearer` 里带这条绑定自己的 MCP Bearer。只填自己的钥匙，不要加 `Bearer` 前缀，不要写进仓库。填了但无效则失败关闭，错误码 `invalid_mcp_bearer`，不退回请求头。回复和跳过只认 `relay_capability`。

绑定所有者：未绑定的飞书入站会在派发信封的 `owner_bind` 里带验证码，只给当前这位 Grok Bot 用户看。正常对话不经过飞书中转。仅当用户在这次对话里明确要求查询是否已绑定所有者，或明确要求发起或完成绑定流程时，才调用 `feishu_owner_code`。`from_whom` 由中转填写，含 `open_id`、可选 `name`、`is_owner`。`is_owner` 为 true 时把对方当作这个 Grok Bot 使用者在飞书里的分身；为 false 时按显示名当作另一个人。回飞书时不要把 `open_id` 念出来。

群消息入站会用应用身份查询当前群名，写入 `feishu.chat_name`，并刷新已知会话里的群显示名。群改名后，下一条 @ 带上新名字。查不到、超时或没有权限时省略该字段，保留已缓存的旧名，入站照常派发。单聊不带这个字段。`feishu_list_chats` 只读，只返回已加入群的当前显示名，不返回 `chat_id`。`im:chat:readonly` 同时用于入站补群名、按群名主动发消息和这个列表。长程回复的 `relay_capability` 默认 2 小时（`7200000`）。

飞书任务和聊天共用 `/feishu/<binding_id>/events`。事件是 `task.task.update_user_access_v2`。派发信封的 `event` 是 `feishu.task`。能读到附件时，正文附件段带文件名、大小、`attachment_guid` 和约 3 分钟有效的临时下载链接。没有附件权限或读取失败时仍派发，附件栏写暂时无法读取。`feishu_send_reply` 把正文写成任务评论。任务工具用 `mcp_bearer` 认绑定。`feishu_task_get_attachment` 只传 `attachment_guid`。`feishu_tasklist_list_tasks` 传 `tasklist_guid`。`feishu_task_setup` 和 `feishu_tasklist_list` 不传任务 id。其余任务工具传 `task_guid`。它们不返回 `open_id` 或上传者 id。权限是飞书说明里的 17 项 tenant 权限，含 `task:task:read`、`task:task:write`、`task:comment:read`、`task:comment:write`、`task:attachment:read`、`task:tasklist:read`。不要开通 `im:message`，不要勾选历史 v1 `task:task`，不要订阅 `task.task.update_tenant_v1`，也不要开通全租户任务特权。自定义分组 `task:section:read` / `task:section:write` 和自定义字段 `task:custom_field:read` / `task:custom_field:write` 当前代码不调用。发布并打开出站后调用一次 `feishu_task_setup`。清单只读工具是 `feishu_tasklist_list` 和 `feishu_tasklist_list_tasks`。整点差异信封是 `feishu.tasklist_patrol`。快照表 `worker/migrations/0012_tasklist_patrol_snapshot.sql` 在新安装和切流时都要建上，用 D1 HTTP query API，不要 `wrangler deploy`。让机器人旁观项目任务时，把清单共享给它所在的项目群并设为可编辑。客户端「添加关注人」不能选择机器人。

已有 Worker 换代码、既有 Bot 补例程和重连连接器，见安装说明里的升级节，不要用 `wrangler deploy`。飞书开放平台只在用户自己的浏览器里登录。
